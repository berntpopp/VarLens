/**
 * The search box of the case and the cohort view, on SQLite and PostgreSQL:
 * text -> tokens -> AST -> SQL. What one term matches is up to the caller.
 *
 * A term is a word, or several words in quotes (a phrase). Words side by side
 * must all be found and stay together under an operator: `NOT missense variant`
 * is `NOT (missense AND variant)`. Precedence: NOT > AND > OR, parentheses group.
 *
 * Operators are case-sensitive uppercase only — "anderson" is a term, not "AND".
 */

// ── Token types ──

export type Token =
  | { type: 'TERM'; value: string }
  | { type: 'AND' }
  | { type: 'OR' }
  | { type: 'NOT' }
  | { type: 'LPAREN' }
  | { type: 'RPAREN' }

// ── AST node types ──

export type AstNode =
  | { type: 'term'; value: string }
  | { type: 'and'; left: AstNode; right: AstNode }
  | { type: 'or'; left: AstNode; right: AstNode }
  | { type: 'not'; operand: AstNode }

// ── Tokenizer ──

const OPERATORS = new Set(['AND', 'OR', 'NOT'])

/** Straight, English, German and French quotes: "a" “a” „a“ «a» »a«, 'a' ‘a’ ‚a‘ ‹a›. */
const DOUBLE_QUOTES = '"“”„‟«»'
const SINGLE_QUOTES = "'‘’‚‛‹›"
const OPENING_QUOTES = new RegExp(`^[${DOUBLE_QUOTES}${SINGLE_QUOTES}]+`)
const CLOSING_QUOTES = new RegExp(`[${DOUBLE_QUOTES}${SINGLE_QUOTES}]+$`)
const CLOSING_DOUBLE_QUOTES = new RegExp(`[${DOUBLE_QUOTES}]+$`)

/**
 * A quoted word is the word. The case search ignores the quotes anyway, the
 * cohort search compared them literally: `NOT "TTN"` excluded nothing there.
 * An apostrophe at the end closes a quote only if one was opened: not in `3'`.
 */
export function unquoteTerm(term: string): string {
  const opening = OPENING_QUOTES.exec(term)?.[0] ?? ''
  const isSingleQuoted = [...opening].some((quote) => SINGLE_QUOTES.includes(quote))
  const bare = term
    .slice(opening.length)
    .replace(isSingleQuoted ? CLOSING_QUOTES : CLOSING_DOUBLE_QUOTES, '')
    .trim()
  return bare === '' ? term : bare
}

/**
 * End of the quoted text that starts at `start`, or -1 if its quote stays open.
 * A closing quote ends a word: `"3'UTR"` and `'3'UTR'` hold their apostrophe.
 */
function quotedEnd(input: string, start: number): number {
  const closing = DOUBLE_QUOTES.includes(input[start]) ? DOUBLE_QUOTES : SINGLE_QUOTES
  for (let i = start + 1; i < input.length; i++) {
    if (closing.includes(input[i]) && /^(?:$|[\s()])/.test(input.charAt(i + 1))) return i + 1
  }
  return -1
}

/** End of the word at `start`. A parenthesis inside it belongs to it: `p.(Val600Glu)`. */
function wordEnd(input: string, start: number): number {
  let open = 0
  for (let i = start; i < input.length; i++) {
    const char = input[i]
    if (/\s/.test(char)) return i
    if (char === '(' && OPERATORS.has(input.slice(start, i))) return i
    if (char === '(') open++
    if (char === ')' && open-- === 0) return i
  }
  return input.length
}

/**
 * The words a text index sees in `term`, on both backends: runs of letters and
 * digits, as SQLite's `unicode61` splits them (`HLA-A` is `HLA` and `A`).
 */
export function searchWords(term: string): string[] {
  return term.match(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu) ?? []
}

export function tokenize(text: string): Token[] {
  // PostgreSQL text cannot hold a NUL, and SQLite ends a query at one.
  const input = text.split('\0').join('')
  const tokens: Token[] = []
  const unclosed = new Set<boolean>()
  let pos = 0
  while (pos < input.length) {
    const char = input[pos]
    if (/\s/.test(char)) {
      pos++
    } else if (char === '(' || char === ')') {
      tokens.push({ type: char === '(' ? 'LPAREN' : 'RPAREN' })
      pos++
    } else {
      let end = -1
      const isDouble = DOUBLE_QUOTES.includes(char)
      if ((isDouble || SINGLE_QUOTES.includes(char)) && !unclosed.has(isDouble)) {
        end = quotedEnd(input, pos)
        // No quote closes from here on: do not look again from every later one.
        if (end === -1) unclosed.add(isDouble)
      }
      if (end === -1) end = wordEnd(input, pos)
      const part = input.slice(pos, end)
      tokens.push(
        OPERATORS.has(part)
          ? { type: part as 'AND' | 'OR' | 'NOT' }
          : { type: 'TERM', value: unquoteTerm(part) }
      )
      pos = end
    }
  }
  return tokens
}

// ── Recursive descent parser ──
// Precedence (lowest to highest): OR < AND < NOT < words side by side < TERM/PAREN

/** Balanced, because SQLite limits the depth of an expression (a pasted gene list). */
function allOf(nodes: AstNode[]): AstNode {
  if (nodes.length === 1) return nodes[0]
  const half = nodes.length >> 1
  return { type: 'and', left: allOf(nodes.slice(0, half)), right: allOf(nodes.slice(half)) }
}

/**
 * One term; `NM_007294.4(BRCA1):c.5266dupC` is a transcript, a gene and a
 * change, which are stored in columns of their own.
 */
function termNode(value: string): AstNode {
  const [, reference, change] = /^([^\s:]+):([cp]\..+)$/.exec(value) ?? []
  if (reference === undefined) return { type: 'term', value }
  const parts = [...reference.split(/[()]/).filter((part) => part !== ''), change]
  return allOf(parts.map((part) => ({ type: 'term', value: part })))
}

/** Terms side by side. Punctuation between words (`BRCA1 / TP53`) is not a word. */
function adjacentTerms(nodes: AstNode[]): AstNode {
  const words = nodes.filter((node) => node.type !== 'term' || searchWords(node.value).length > 0)
  return allOf(words.length > 0 ? words : nodes.slice(0, 1))
}

export function parse(tokens: Token[]): AstNode {
  if (tokens.length === 0) throw new Error('Empty search expression')

  let pos = 0

  function peek(): Token | undefined {
    return tokens[pos]
  }

  function advance(): Token {
    if (pos >= tokens.length) throw new Error('Unexpected end of expression')
    const token = tokens[pos]!
    pos++
    return token
  }

  // OR: lowest precedence
  function parseOr(): AstNode {
    let left = parseAnd()
    while (peek()?.type === 'OR') {
      advance() // consume OR
      const right = parseAnd()
      left = { type: 'or', left, right }
    }
    return left
  }

  // AND: medium precedence; `a NOT b` is `a AND NOT b`
  function parseAnd(): AstNode {
    let left = parseNot()
    while (peek()?.type === 'AND' || peek()?.type === 'NOT') {
      if (peek()?.type === 'AND') advance()
      const right = parseNot()
      left = { type: 'and', left, right }
    }
    return left
  }

  // NOT: high precedence (unary prefix)
  function parseNot(): AstNode {
    if (peek()?.type === 'NOT') {
      advance() // consume NOT
      const operand = parseNot() // NOT is right-associative
      return { type: 'not', operand }
    }
    const nodes = [parsePrimary()]
    while (peek()?.type === 'TERM' || peek()?.type === 'LPAREN') nodes.push(parsePrimary())
    return adjacentTerms(nodes)
  }

  // Primary: term or parenthesized expression
  function parsePrimary(): AstNode {
    const token = peek()
    if (!token) throw new Error('Unexpected end of expression')

    if (token.type === 'LPAREN') {
      advance() // consume (
      const node = parseOr()
      const closing = advance()
      if (closing.type !== 'RPAREN') {
        throw new Error('Expected closing parenthesis')
      }
      return node
    }

    if (token.type === 'TERM') {
      advance()
      return termNode(token.value)
    }

    throw new Error(`Unexpected token: ${token.type}`)
  }

  const ast = parseOr()

  if (pos < tokens.length) {
    throw new Error(`Unexpected token at position ${pos}: ${tokens[pos]?.type}`)
  }

  return ast
}

// ── SQL emission ──

/**
 * "Does not match `operand`", for SQLite and PostgreSQL. A term over a column
 * without a value (no gene, OMIM number or HGVS text) is NULL, not false, and
 * a bare NOT keeps it NULL: the search then dropped every unannotated variant.
 */
export function negatedMatchSql(operand: string): string {
  return `(NOT COALESCE((${operand}), FALSE))`
}

/** Render the AST as a SQL boolean expression; `emitTerm` renders one leaf. */
export function emitBooleanSql(ast: AstNode, emitTerm: (term: string) => string): string {
  switch (ast.type) {
    case 'term':
      return emitTerm(ast.value)
    case 'and':
      return `(${emitBooleanSql(ast.left, emitTerm)} AND ${emitBooleanSql(ast.right, emitTerm)})`
    case 'or':
      return `(${emitBooleanSql(ast.left, emitTerm)} OR ${emitBooleanSql(ast.right, emitTerm)})`
    case 'not':
      return negatedMatchSql(emitBooleanSql(ast.operand, emitTerm))
  }
}

/**
 * The expression a search box holds. Text that is no valid expression (an
 * operator without its term, an unbalanced parenthesis) is read as plain
 * words, operators included; `onMalformed` is told why.
 */
export function parseSearch(query: string, onMalformed?: (error: unknown) => void): AstNode {
  const tokens = tokenize(query)
  try {
    return parse(tokens)
  } catch (error) {
    onMalformed?.(error)
    const words = tokens.flatMap((token) =>
      token.type === 'TERM'
        ? [termNode(token.value)]
        : OPERATORS.has(token.type)
          ? [{ type: 'term' as const, value: token.type }]
          : []
    )
    return words.length > 0 ? adjacentTerms(words) : { type: 'term', value: query.trim() }
  }
}

/** SQL of a search box; `emitTerm` renders one term. */
export function booleanSearchSql(
  query: string,
  emitTerm: (term: string) => string,
  onMalformed?: (error: unknown) => void
): string {
  return emitBooleanSql(parseSearch(query, onMalformed), emitTerm)
}
