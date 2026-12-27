"""
Generate golden reference files for TypeScript statistical test validation.
"""
import json
import numpy as np
from scipy import stats
from scipy.stats import beta as beta_dist
from statsmodels.stats.multitest import multipletests

def generate_fisher_references():
    cases = []
    tables = [
        [[10, 5], [3, 12]],
        [[0, 10], [10, 0]],
        [[5, 5], [5, 5]],
        [[1, 0], [0, 1]],
        [[100, 50], [30, 120]],
        [[0, 0], [5, 5]],
        [[3, 0], [0, 4]],
    ]
    for table in tables:
        t = np.array(table)
        oddsratio, pvalue = stats.fisher_exact(t)
        cases.append({
            "table": table,
            "p_value": float(pvalue),
            "odds_ratio": float(oddsratio) if np.isfinite(oddsratio) else None,
        })
    return cases

def generate_fdr_references():
    cases = []
    pvalue_sets = [
        [0.001, 0.01, 0.05, 0.1, 0.5],
        [0.0001, 0.001, 0.01, 0.1, 0.2, 0.3, 0.5, 0.8],
        [0.5, 0.5, 0.5],
        [0.01],
    ]
    for pvals in pvalue_sets:
        reject, corrected, _, _ = multipletests(pvals, method='fdr_bh')
        cases.append({
            "p_values": pvals,
            "q_values": [float(q) for q in corrected],
        })
    return cases

def generate_weight_references():
    cases = []
    mafs = [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5]
    for maf in mafs:
        w = float(beta_dist.pdf(maf, 1, 25))
        cases.append({"maf": maf, "beta_1_25_weight": w})
    return cases

def generate_firth_references():
    cases = []
    burden = [1.0, 2.0, 1.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    y = [1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    cases.append({
        "name": "perfect_separation",
        "burden": burden,
        "y": y,
        "covariates": None,
        "standard_logit_converged": False,
        "firth_required": True,
    })

    burden2 = [1.0, 2.0, 1.5, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    y2 = [1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    cases.append({
        "name": "quasi_separation",
        "burden": burden2,
        "y": y2,
        "covariates": None,
        "firth_required": True,
    })
    return cases

def generate_firth_lrt_references():
    """Penalised likelihood-ratio p-values (R logistf's test) from the `firthmodels` package."""
    from firthmodels import FirthLogisticRegression

    def reference(name, burden, y, covariates=None):
        X = burden[:, None] if covariates is None else np.column_stack([burden, covariates])
        model = FirthLogisticRegression(gtol=1e-8, xtol=1e-8, max_iter=500).fit(X, y)
        model.lrt([0])
        return {
            "name": name,
            "burden": burden.tolist(),
            "y": y.tolist(),
            "covariates": None if covariates is None else covariates.tolist(),
            "beta": float(model.coef_[0]),
            "lrt_p_value": float(model.lrt_pvalues_[0]),
        }

    cases = []
    # carriers / cases v carriers / controls
    tables = [(1, 50, 0, 50), (3, 50, 0, 50), (5, 50, 0, 200), (8, 50, 0, 200),
              (10, 50, 0, 50), (20, 50, 0, 200), (0, 50, 6, 50), (5, 20, 5, 20),
              (20, 100, 7, 100), (3, 50, 0, 200), (4, 50, 0, 200), (6, 50, 1, 200), (8, 50, 1, 200), (8, 50, 2, 200)]
    for a, n_a, b, n_b in tables:
        burden = np.array([1.0] * a + [0.0] * (n_a - a) + [1.0] * b + [0.0] * (n_b - b))
        y = np.array([1] * n_a + [0] * n_b)
        cases.append(reference(f"{a}/{n_a} v {b}/{n_b}", burden, y))

    # Ten cases with a private variant each, ten controls sharing one: Beta(1, 25) weights at
    # allele frequencies 1/500 and 10/500.
    private, shared = beta_dist.pdf([1 / 500, 10 / 500], 1, 25)
    burden = np.array([private] * 10 + [0.0] * 40 + [shared] * 10 + [0.0] * 190)
    cases.append(reference("private v shared variants, beta weights", burden, np.array([1] * 50 + [0] * 200)))

    rng = np.random.default_rng(7)
    y = np.array([1] * 30 + [0] * 40)
    covariates = np.column_stack([rng.integers(20, 80, 70), rng.integers(0, 2, 70)]).astype(float)
    # Beta(1, 25)-like weights, carriers in cases only.
    burden = np.where(y == 1, rng.choice([0, 0.4, 7.5, 21.0], 70, p=[0.7, 0.1, 0.1, 0.1]), 0.0)
    cases.append(reference("weighted, separated, two covariates", burden, y, covariates))
    burden = np.where(rng.uniform(size=70) < 0.25, 12.5, 0.0)
    cases.append(reference("weighted, not separated, two covariates", burden, y, covariates))
    return cases

if __name__ == "__main__":
    import os
    out_dir = "tests/fixtures/golden"
    os.makedirs(out_dir, exist_ok=True)
    refs = {
        "fisher-reference.json": generate_fisher_references(),
        "fdr-reference.json": generate_fdr_references(),
        "weights-reference.json": generate_weight_references(),
        "firth-reference.json": generate_firth_references(),
        "firth-lrt-reference.json": generate_firth_lrt_references(),
    }
    for filename, data in refs.items():
        path = os.path.join(out_dir, filename)
        with open(path, "w") as f:
            json.dump(data, f, indent=2)
        print(f"Wrote {path}")
