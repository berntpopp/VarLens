-- A gene text of any length.
--
-- A tsvector holds at most 1 MB, and SnpEff joins every gene of a deletion with
-- `&`: a list above about 0.9 MB was refused by the generated search_document
-- column, and with it the whole import. The document now covers the first
-- 100,000 characters of the row's text; a longer row also gets the entry
-- `text too long`, which no text can produce. A search through the index asks
-- for the word or that entry and then compares the columns themselves
-- (postgres-case-search-sql.ts), so every word of the row is still found.
--
-- 100,000 characters always fit. The worst case is hyphenated words of 4-byte
-- letters, stored once as a whole and once per part: about 0.9 MB.
--
-- Only the function changes. The stored documents stay valid, because every one
-- of them holds the row's whole text; no table is rewritten.
CREATE OR REPLACE FUNCTION "__schema__".compute_variants_search_doc(
  gene_symbol     text,
  consequence     text,
  omim_mim_number text,
  func            text,
  transcript      text,
  cdna            text,
  aa_change       text
) RETURNS tsvector
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT to_tsvector('simple', left(whole.text, 100000))
         || CASE WHEN length(whole.text) > 100000 THEN $marker$'text too long'$marker$ ELSE '' END::tsvector
    FROM (SELECT concat_ws(' ', gene_symbol, consequence, omim_mim_number, func, transcript, cdna,
                           aa_change)) AS whole(text);
$$;
