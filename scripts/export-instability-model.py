"""Convert SLF's random forest snow instability model to JSON for the TypeScript pipeline.

Model: Mayer, S., van Herwijnen, A., Techel, F. and Schweizer, J. (2022): A random forest model to
assess snow instability from simulated snow stratigraphy, The Cryosphere 16, 4593-4615.
Source: https://gitlabext.wsl.ch/mayers/random_forest_snow_instability_model (MIT licence),
file RF_instability_model.sav, saved with joblib from scikit-learn 0.22.1.

The .sav file is a pickle. Unpickling normally runs whatever the file names, so this script never
imports scikit-learn, numpy or joblib: every class the file refers to is replaced by an inert stub
that only records its arguments, and anything not on the allow-list below is refused. Array data,
which joblib writes as raw bytes between the pickle opcodes, is decoded with struct.

Usage (standard library only):
    python3 -I scripts/export-instability-model.py path/to/RF_instability_model.sav \
        pipeline/models/rf-instability.json
"""

import io
import json
import math
import pickle
import struct
import sys

FEATURES = ["viscdefrate", "rcflat", "sphericity", "grainsize", "penetrationdepth", "slab_rhogs"]


class Stub:
    """Stands in for any allowed class: records constructor args and pickled state."""

    def __init__(self, *args):
        self.args = args
        self.state = None

    def __setstate__(self, state):
        self.state = state


def make_stub(name):
    return type(name, (Stub,), {})


class DType(Stub):
    """numpy.dtype(spec, align, copy) followed by __setstate__(version, order, subdtype, names, fields, ...)."""

    def kind(self):
        spec = self.args[0]
        order = self.state[1] if self.state else "<"
        if order not in ("<", "|", "="):
            raise ValueError(f"unexpected byte order {order!r}")
        names = self.state[3] if self.state else None
        if names:  # structured dtype
            fields = self.state[4]
            return ("struct", [(n, fields[n][0], fields[n][1]) for n in names], self.state[5])
        return ("scalar", spec)


SCALAR_FORMATS = {"f8": ("d", 8), "f4": ("f", 4), "i8": ("q", 8), "i4": ("i", 4), "u8": ("Q", 8), "u1": ("B", 1)}


def itemsize(dt):
    k = dt.kind()
    return k[2] if k[0] == "struct" else SCALAR_FORMATS[k[1]][1]


class Array:
    def __init__(self, dtype, shape, raw):
        self.dtype = dtype
        self.shape = shape
        self.raw = raw

    def values(self):
        k = self.dtype.kind()
        if k[0] == "scalar":
            fmt, size = SCALAR_FORMATS[k[1]]
            n = len(self.raw) // size
            return list(struct.unpack(f"<{n}{fmt}", self.raw))
        # structured: list of dicts
        names, size = k[1], k[2]
        out = []
        for off in range(0, len(self.raw), size):
            rec = {}
            for name, fdt, foff in names:
                fmt, fsize = SCALAR_FORMATS[fdt.args[0]]
                rec[name] = struct.unpack_from(f"<{fmt}", self.raw, off + foff)[0]
            out.append(rec)
        return out


class Wrapper(Stub):
    """joblib.numpy_pickle.NumpyArrayWrapper: the array's bytes follow its BUILD opcode."""


def scalar(dtype, raw):
    """numpy.core.multiarray.scalar(dtype, bytes): a numpy scalar such as an np.float64."""
    if isinstance(raw, str):  # protocol 2 pickles bytes from Python 2 as latin-1 text
        raw = raw.encode("latin-1")
    fmt, size = SCALAR_FORMATS[dtype.args[0]]
    return struct.unpack(f"<{fmt}", raw[:size])[0]


ALLOWED = {
    ("joblib.numpy_pickle", "NumpyArrayWrapper"): Wrapper,
    ("numpy.core.multiarray", "scalar"): scalar,
    ("numpy", "dtype"): DType,
    ("numpy", "ndarray"): make_stub("ndarray"),
    ("sklearn.ensemble._forest", "RandomForestClassifier"): make_stub("RandomForestClassifier"),
    ("sklearn.tree._classes", "DecisionTreeClassifier"): make_stub("DecisionTreeClassifier"),
    ("sklearn.tree._tree", "Tree"): make_stub("Tree"),
}


class SafeUnpickler(pickle._Unpickler):
    dispatch = dict(pickle._Unpickler.dispatch)

    def find_class(self, module, name):
        try:
            return ALLOWED[(module, name)]
        except KeyError:
            raise pickle.UnpicklingError(f"refusing to load {module}.{name}") from None

    def load_build(self):
        pickle._Unpickler.load_build(self)
        w = self.stack[-1]
        if isinstance(w, Wrapper):
            s = w.state
            if s["dtype"].args[0] == "O":
                raise pickle.UnpicklingError("object arrays are not supported")
            count = math.prod(s["shape"])
            raw = self.read(count * itemsize(s["dtype"]))
            self.stack[-1] = Array(s["dtype"], s["shape"], raw)

    dispatch[pickle.BUILD[0]] = load_build


def main(src, dst):
    with open(src, "rb") as f:
        forest = SafeUnpickler(io.BytesIO(f.read())).load()
    fs = forest.state
    classes = fs["classes_"].values()
    if classes != [0.0, 1.0] or fs["n_features_"] != len(FEATURES):
        raise SystemExit(f"unexpected model: classes {classes}, {fs['n_features_']} features")
    trees = []
    for est in fs["estimators_"]:
        t = est.state["tree_"].state
        nodes = t["nodes"].values()
        values = t["values"].values()  # node_count x n_outputs(1) x n_classes(2), class counts
        if len(values) != 2 * len(nodes):
            raise SystemExit("unexpected tree value shape")
        left, right, feature, threshold, p = [], [], [], [], []
        for i, n in enumerate(nodes):
            left.append(n["left_child"])
            right.append(n["right_child"])
            feature.append(n["feature"])
            threshold.append(n["threshold"])
            c0, c1 = values[2 * i], values[2 * i + 1]
            # Leaf probability of class 0, which the model's authors read as "unstable"
            # (P_unstable = predict_proba(...)[:, 0]). Only leaves are used.
            p.append(round(c0 / (c0 + c1), 6) if n["left_child"] == -1 else 0)
        trees.append({"left": left, "right": right, "feature": feature, "threshold": threshold, "p": p})
    out = {
        "source": "Mayer et al. (2022), The Cryosphere 16, 4593-4615; "
        "https://gitlabext.wsl.ch/mayers/random_forest_snow_instability_model (MIT licence)",
        "generatedBy": "scripts/export-instability-model.py",
        "features": FEATURES,
        "trees": trees,
    }
    with open(dst, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print(f"{len(trees)} trees, {sum(len(t['left']) for t in trees)} nodes -> {dst}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
