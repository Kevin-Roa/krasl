"""Krasl Python host.

Runs inside a real CPython process (Node) or inside Pyodide (browser) and serves the
Krasl bridge protocol: JSON messages carrying values, object references and calls in
both directions. Every pip package works as usual because this *is* CPython.

Wire format (one JSON document per message):
  request : {"id": n, "op": "...", ...}
  response: {"re": n, "ok": value} | {"re": n, "err": {...}}
  notice  : {"op": "out", "data": "..."} (no id, no response)
Special values: {"$r": id, "o": owner, "t": type, "c": callable, "k": kind} references,
{"$f": "nan"|"inf"|"-inf"}, {"$i": "<bigint>"}, {"$b": base64, "dt": dtype, "sh": shape},
{"$s": [...]} sets, {"$m": [[k, v], ...]} maps, {"$d": {...}} dicts with $-keys,
{"$date": iso}, {"$u": 1} undefined.
"""
import sys, os, json, ast, base64, types, importlib, importlib.util, traceback, io, math, weakref, builtins, itertools

PY_KIND_MODULE = "m"
PY_KIND_FUNC = "f"
PY_KIND_CLASS = "c"
PY_KIND_OTHER = "o"

def _numpy():
    # only use numpy if the program already imported it (never import it implicitly)
    return sys.modules.get("numpy")


class JsError(Exception):
    """An exception raised by JavaScript / Krasl code (or another language) called from Python."""
    def __init__(self, type_, message, stack=None):
        super().__init__(f"{type_}: {message}")
        self.js_type = type_
        self.js_message = message
        self.js_stack = stack


class Host:
    def __init__(self, transport):
        self.t = transport
        self.handles = {}          # hid -> [obj, count]
        self.ids = {}              # id(obj) -> hid
        self.next_hid = 1
        self.next_req = 1
        self.js_refs = weakref.WeakValueDictionary()  # js id -> JsRef
        self.pending_release = []  # [[jsid, n], ...]
        self.modules = {}          # krasl module id -> namespace dict
        self.blocks = {}           # (mod, blk) -> compiled
        self.out_buf = []
        self.out_len = 0
        self.iterators = {}

    # ------------------------------------------------------------------ output
    def write_out(self, s, fd=1):
        if not s:
            return
        self.out_buf.append((fd, s))
        self.out_len += len(s)
        if self.out_len > 8192 or ("\n" in s and self.out_len > 0 and self._stream_mode):
            self.flush_out()

    _stream_mode = True

    def flush_out(self):
        if not self.out_buf:
            return
        # merge consecutive chunks per fd
        merged = []
        for fd, s in self.out_buf:
            if merged and merged[-1][0] == fd:
                merged[-1][1].append(s)
            else:
                merged.append((fd, [s]))
        self.out_buf = []
        self.out_len = 0
        for fd, parts in merged:
            self.t.send({"op": "out", "fd": fd, "data": "".join(parts)})

    def send(self, msg):
        self.flush_out()
        if self.pending_release:
            msg["rel"] = self.pending_release
            self.pending_release = []
        self.t.send(msg)

    # ---------------------------------------------------------------- handles
    def make_ref(self, obj):
        key = id(obj)
        hid = self.ids.get(key)
        if hid is not None and self.handles.get(hid, [None])[0] is obj:
            self.handles[hid][1] += 1
        else:
            hid = self.next_hid
            self.next_hid += 1
            self.handles[hid] = [obj, 1]
            self.ids[key] = hid
        if isinstance(obj, types.ModuleType):
            kind = PY_KIND_MODULE
        elif isinstance(obj, type):
            kind = PY_KIND_CLASS
        elif isinstance(obj, (types.FunctionType, types.BuiltinFunctionType, types.MethodType)):
            kind = PY_KIND_FUNC
        else:
            kind = PY_KIND_OTHER
        return {"$r": hid, "o": "py", "t": type(obj).__name__, "c": 1 if callable(obj) else 0, "k": kind}

    def release(self, items):
        for hid, n in items:
            h = self.handles.get(hid)
            if h is None:
                continue
            h[1] -= n
            if h[1] <= 0:
                del self.handles[hid]
                if self.ids.get(id(h[0])) == hid:
                    del self.ids[id(h[0])]

    # --------------------------------------------------------------- encoding
    def enc(self, o, depth=0):
        if o is None or o is True or o is False:
            return o
        t = type(o)
        if t is str:
            return o
        if t is int:
            if -9007199254740991 <= o <= 9007199254740991:
                return o
            return {"$i": str(o)}
        if t is float:
            if math.isfinite(o):
                return o
            return {"$f": "nan" if o != o else ("inf" if o > 0 else "-inf")}
        if t is list or t is tuple:
            if depth > 200:
                return self.make_ref(o)
            return [self.enc(x, depth + 1) for x in o]
        if t is dict:
            if depth > 200:
                return self.make_ref(o)
            if all(type(k) is str for k in o):
                d = {k: self.enc(v, depth + 1) for k, v in o.items()}
                if any(k[:1] == "$" for k in o):
                    return {"$d": d}
                return d
            return {"$m": [[self.enc(k, depth + 1), self.enc(v, depth + 1)] for k, v in o.items()]}
        if t is JsRef:
            return {"$r": o._id, "o": "js"}
        if t is _Raw:
            return o.v
        if t is bytes or t is bytearray or t is memoryview:
            return {"$b": base64.b64encode(bytes(o)).decode("ascii"), "dt": "u1"}
        if t is set or t is frozenset:
            return {"$s": [self.enc(x, depth + 1) for x in o]}
        np = _numpy()
        if np is not None:
            if isinstance(o, np.generic):
                return self.enc(o.item(), depth)
        if isinstance(o, BaseException):
            return self.make_ref(o)
        if t.__name__ == "datetime" and t.__module__ == "datetime":
            return {"$date": o.isoformat(), "tz": o.tzinfo is not None}
        if isinstance(o, range) and len(o) <= 100000:
            return list(o)
        return self.make_ref(o)

    def dec(self, o):
        t = type(o)
        if t is list:
            return [self.dec(x) for x in o]
        if t is dict:
            if o:
                k0 = next(iter(o))
                if k0[:1] == "$":
                    if k0 == "$r":
                        if o.get("o") == "py":
                            h = self.handles.get(o["$r"])
                            if h is None:
                                raise ReferenceError("stale Python object reference")
                            return h[0]
                        return self.js_ref(o)
                    if k0 == "$f":
                        return float(o["$f"])
                    if k0 == "$i":
                        return int(o["$i"])
                    if k0 == "$b":
                        return self.dec_buffer(o)
                    if k0 == "$s":
                        return set(self.dec(x) for x in o["$s"])
                    if k0 == "$m":
                        return {self.dec(k): self.dec(v) for k, v in o["$m"]}
                    if k0 == "$d":
                        return {k: self.dec(v) for k, v in o["$d"].items()}
                    if k0 == "$date":
                        import datetime
                        s = o["$date"].replace("Z", "+00:00")
                        return datetime.datetime.fromisoformat(s)
                    if k0 == "$u":
                        return None
                    if k0 == "$sl":
                        return slice(*o["$sl"])
            return {k: self.dec(v) for k, v in o.items()}
        return o

    def dec_buffer(self, o):
        raw = base64.b64decode(o["$b"])
        dt = o.get("dt", "u1")
        if dt == "u1" and not o.get("ta"):
            return raw
        np = _numpy()
        if np is None:
            try:
                import numpy as np  # noqa
            except ImportError:
                np = None
        if np is not None:
            arr = np.frombuffer(raw, dtype={"f8": np.float64, "f4": np.float32, "i4": np.int32, "i2": np.int16,
                                            "i1": np.int8, "u4": np.uint32, "u2": np.uint16, "u1": np.uint8,
                                            "i8": np.int64, "u8": np.uint64}[dt]).copy()
            if o.get("sh"):
                arr = arr.reshape(o["sh"])
            return arr
        import array
        code = {"f8": "d", "f4": "f", "i4": "i", "i2": "h", "i1": "b", "u4": "I", "u2": "H", "u1": "B", "i8": "q", "u8": "Q"}[dt]
        a = array.array(code)
        a.frombytes(raw)
        return a

    def js_ref(self, o):
        jid = o["$r"]
        r = self.js_refs.get(jid)
        if r is not None:
            r._n += 1
            if o.get("self") is not None:
                r = JsRef(self, jid, o.get("t"), o.get("c"), self_id=o.get("self"), counted=False)
                self.pending_release.append([jid, 1])
            return r
        r = JsRef(self, jid, o.get("t"), o.get("c"), self_id=o.get("self"))
        if o.get("self") is None:
            self.js_refs[jid] = r
        return r

    def enc_err(self, e):
        # hide the bridge's own frames: users only care about their code and libraries
        t = e.__traceback__
        while t is not None and t.tb_frame.f_code.co_filename == __file__:
            t = t.tb_next
        tb = "".join(traceback.format_exception(type(e), e, t))
        out = {"type": type(e).__name__, "msg": str(e), "tb": tb, "ref": self.make_ref(e)}
        if isinstance(e, JsError):
            out["js"] = 1
        return out

    # ---------------------------------------------------------------- requests
    def request(self, msg):
        """Send a request to JS and wait for the response, serving nested requests meanwhile."""
        rid = self.next_req
        self.next_req += 1
        msg["id"] = rid
        if self.inproc:
            # in-process (Pyodide): JS answers synchronously, serving nested calls itself
            self.flush_out()
            if self.pending_release:
                msg["rel"] = self.pending_release
                self.pending_release = []
            return self.on_response(self.t.roundtrip(msg))
        self.send(msg)
        return self.wait(rid)

    inproc = False

    def on_response(self, m):
        if "rel" in m:
            self.release(m.pop("rel"))
        if "err" in m:
            err = m["err"]
            if err.get("pyref") is not None:
                h = self.handles.get(err["pyref"])
                if h is not None and isinstance(h[0], BaseException):
                    raise h[0]
            raise JsError(err.get("type", "Error"), err.get("msg", ""), err.get("stack"))
        return self.dec(m.get("ok"))

    def dispatch(self, m):
        """Handle one request and return the response (in-process mode)."""
        if "rel" in m:
            self.release(m.pop("rel"))
        rid = m.get("id")
        try:
            result = getattr(self, "op_" + m["op"])(m)
            resp = {"re": rid, "ok": self.enc(result)}
        except BaseException as e:  # noqa
            resp = {"re": rid, "err": self.enc_err(e)}
        self.flush_out()
        if self.pending_release:
            resp["rel"] = self.pending_release
            self.pending_release = []
        return resp

    def wait(self, rid):
        while True:
            m = self.t.recv()
            if m is None:
                os._exit(0)
            if "rel" in m:
                self.release(m.pop("rel"))
            if "re" in m:
                if m["re"] != rid:
                    raise RuntimeError(f"krasl bridge: unexpected response {m['re']} (waiting for {rid})")
                if "err" in m:
                    err = m["err"]
                    if err.get("pyref") is not None:
                        h = self.handles.get(err["pyref"])
                        if h is not None and isinstance(h[0], BaseException):
                            raise h[0]
                    raise JsError(err.get("type", "Error"), err.get("msg", ""), err.get("stack"))
                return self.dec(m.get("ok"))
            self.handle(m)

    def handle(self, m):
        rid = m.get("id")
        op = m.get("op")
        try:
            fn = getattr(self, "op_" + op)
            result = fn(m)
            if rid is not None:
                self.send({"re": rid, "ok": self.enc(result)})
        except BaseException as e:  # noqa
            if isinstance(e, SystemExit) and rid is None:
                raise
            if rid is not None:
                self.send({"re": rid, "err": self.enc_err(e)})
            else:
                traceback.print_exc()

    def serve(self):
        while True:
            m = self.t.recv()
            if m is None:
                return
            if "rel" in m:
                self.release(m.pop("rel"))
            if "op" in m:
                self.handle(m)

    # ---------------------------------------------------------------- modules
    def namespace(self, mod, file=None):
        ns = self.modules.get(mod)
        if ns is None:
            name = "__main__" if not self.modules else "krasl_" + os.path.splitext(os.path.basename(file or "module"))[0]
            m = types.ModuleType(name)
            ns = m.__dict__
            ns["__builtins__"] = builtins
            ns["__file__"] = file
            self.modules[mod] = ns
            if file:
                d = os.path.dirname(os.path.abspath(file))
                if d not in sys.path:
                    sys.path.insert(0, d)
        return ns

    def get_block(self, m):
        key = (m["mod"], m["blk"])
        blk = self.blocks.get(key)
        if blk is not None:
            return blk
        ns = self.namespace(m["mod"], m.get("file"))
        code = m["code"]
        mode = m["mode"]
        ins = m.get("ins") or []
        outs = m.get("outs") or []
        expr = bool(m.get("e"))
        filename = m.get("file") or "<krasl>"
        line = max(1, int(m.get("ln") or 1))
        if mode == "eval":
            tree = ast.parse(code.strip(), filename, "eval")
            ast.increment_lineno(tree, line - 1)
            fn_tree = _make_fn(ins, [ast.Return(value=tree.body)], tree.body)
            local = {}
            exec(compile(fn_tree, filename, "exec"), ns, local)
            blk = ("eval", local["__krasl_fn__"], ins, outs)
        elif mode == "mod":
            tree = ast.parse(code, filename, "exec")
            ast.increment_lineno(tree, line - 1)
            if expr and tree.body and isinstance(tree.body[-1], ast.Expr):
                last = tree.body[-1]
                tree.body[-1] = ast.Assign(targets=[ast.Name(id="__krasl_result__", ctx=ast.Store())], value=last.value)
                ast.copy_location(tree.body[-1], last)
                ast.fix_missing_locations(tree)
            blk = ("mod", compile(tree, filename, "exec"), ins, outs)
        else:  # fn: wrap in a function so locals/closures behave like real Python
            tree = ast.parse(code, filename, "exec")
            ast.increment_lineno(tree, line - 1)
            body = tree.body or [ast.Pass()]
            if expr and isinstance(body[-1], ast.Expr):
                last = body[-1]
                body[-1] = ast.Return(value=last.value)
                ast.copy_location(body[-1], last)
            params = list(ins)
            if outs:
                capture = ast.parse(
                    "__krasl_out__.update({k: v for k, v in locals().items() if k in __krasl_names__})").body[0]
                body = [ast.Try(body=body, handlers=[], orelse=[], finalbody=[capture])]
            mod_tree = _make_fn(["__krasl_out__", "__krasl_names__"] + params, body, tree.body[0] if tree.body else None)
            local = {}
            exec(compile(mod_tree, filename, "exec"), ns, local)
            blk = ("fn", local["__krasl_fn__"], ins, frozenset(outs))
        self.blocks[key] = blk
        return blk

    def op_exec(self, m):
        kind, obj, ins, outs = self.get_block(m)
        vals = [self.dec(v) for v in m.get("vals", [])]
        if kind == "eval":
            return {"r": obj(*vals)}
        if kind == "mod":
            ns = self.namespace(m["mod"])
            for k, v in zip(ins, vals):
                ns[k] = v
            ns.pop("__krasl_result__", None)
            exec(obj, ns)
            res = ns.pop("__krasl_result__", None)
            if outs:
                return {"r": res, "o": {k: ns.get(k) for k in outs}}
            return {"r": res}
        out = {}
        res = obj(out, outs, *vals)
        if outs:
            return {"r": res, "o": out}
        return {"r": res}

    def op_import(self, m):
        ns = self.namespace(m["mod"], m.get("file"))
        spec = m["spec"]
        alias = m.get("alias")
        names = m.get("names")
        if m.get("src") is not None:
            modname = os.path.splitext(os.path.basename(spec))[0].replace("-", "_")
            mod = types.ModuleType(modname)
            mod.__file__ = spec
            sys.modules[modname] = mod
            exec(compile(m["src"], spec, "exec"), mod.__dict__)
            top = mod
            bind = alias or modname
        elif spec.endswith(".py") or "/" in spec or "\\" in spec:
            base = os.path.dirname(os.path.abspath(m.get("file") or "."))
            path = spec if os.path.isabs(spec) else os.path.normpath(os.path.join(base, spec))
            modname = os.path.splitext(os.path.basename(path))[0]
            if os.path.isdir(path):
                path = os.path.join(path, "__init__.py")
            s = importlib.util.spec_from_file_location(modname, path)
            mod = importlib.util.module_from_spec(s)
            sys.modules[modname] = mod
            s.loader.exec_module(mod)
            top = mod
            bind = alias or modname
        else:
            mod = importlib.import_module(spec)
            top = importlib.import_module(spec.split(".")[0])
            bind = alias
            if names is None:
                if alias is None:
                    bind = spec.split(".")[0]
                    mod = top
        if names is not None:
            out = {}
            for name, as_ in names:
                try:
                    v = getattr(mod, name)
                except AttributeError:
                    v = importlib.import_module(spec + "." + name)
                ns[as_] = v
                out[as_] = v
            if alias:
                ns[alias] = mod
                out[alias] = mod
            return out
        ns[bind] = mod
        return mod

    # ------------------------------------------------------------ object ops
    def obj(self, m):
        h = self.handles.get(m["ref"])
        if h is None:
            raise ReferenceError("stale Python object reference")
        return h[0]

    def op_get(self, m):
        o = self.obj(m)
        name = m["name"]
        try:
            return getattr(o, name)
        except AttributeError:
            # dict-style objects: allow obj.key
            if hasattr(o, "__getitem__") and not isinstance(o, (str, bytes)):
                try:
                    return o[name]
                except Exception:
                    pass
            if isinstance(o, types.ModuleType):
                try:
                    return importlib.import_module(o.__name__ + "." + name)
                except ImportError:
                    pass
            raise

    def op_getpath(self, m):
        o = self.obj(m)
        for name in m["path"]:
            o = getattr(o, name)
        return o

    def op_set(self, m):
        setattr(self.obj(m), m["name"], self.dec(m["val"]))

    def op_del(self, m):
        delattr(self.obj(m), m["name"])

    def op_has(self, m):
        return hasattr(self.obj(m), m["name"])

    def op_item(self, m):
        return self.obj(m)[self.dec(m["key"])]

    def op_setitem(self, m):
        self.obj(m)[self.dec(m["key"])] = self.dec(m["val"])

    def op_delitem(self, m):
        del self.obj(m)[self.dec(m["key"])]

    def op_call(self, m):
        o = self.obj(m)
        if m.get("path"):
            for name in m["path"]:
                o = getattr(o, name)
        args = [self.dec(a) for a in m.get("args", [])]
        kw = m.get("kw")
        if kw:
            return o(*args, **{k: self.dec(v) for k, v in kw.items()})
        return o(*args)

    def op_repr(self, m):
        return repr(self.obj(m))

    def op_str(self, m):
        return str(self.obj(m))

    def op_dir(self, m):
        o = self.obj(m)
        if isinstance(o, dict):
            return [k for k in o.keys() if isinstance(k, str)]
        return [n for n in dir(o) if not n.startswith("__")]

    def op_len(self, m):
        return len(self.obj(m))

    def op_bool(self, m):
        return bool(self.obj(m))

    def op_iter(self, m):
        it = iter(self.obj(m))
        return _Raw(self.make_ref(it))

    def op_next(self, m):
        it = self.obj(m)
        n = m.get("n", 64)
        items = list(itertools.islice(it, n))
        return {"items": items, "done": len(items) < n}

    def op_binop(self, m):
        import operator
        a = self.dec(m["a"])
        b = self.dec(m["b"])
        return getattr(operator, m["fn"])(a, b)

    def op_unop(self, m):
        import operator
        return getattr(operator, m["fn"])(self.dec(m["a"]))

    def op_contains(self, m):
        return self.dec(m["key"]) in self.obj(m)

    def op_isinst(self, m):
        return isinstance(self.dec(m["a"]), self.dec(m["b"]))

    def op_eq(self, m):
        return self.dec(m["a"]) == self.dec(m["b"])

    def op_tojs(self, m):
        """Deep conversion of a Python object to plain JS data."""
        o = self.obj(m)
        return self.to_plain(o)

    def to_plain(self, o, depth=0):
        if depth > 100:
            return repr(o)
        np = _numpy()
        if np is not None and isinstance(o, np.ndarray):
            if o.ndim == 1 and o.dtype.kind in "fiu" and o.dtype.itemsize in (1, 2, 4, 8):
                dt = {"f": "f", "i": "i", "u": "u"}[o.dtype.kind] + str(o.dtype.itemsize)
                if dt == "f2":
                    o = o.astype(np.float32); dt = "f4"
                if dt in ("i8", "u8"):
                    # JS numbers are doubles: 64-bit ints travel as float64 (exact up to 2**53)
                    o = o.astype(np.float64); dt = "f8"
                return _Raw({"$b": base64.b64encode(np.ascontiguousarray(o).tobytes()).decode("ascii"), "dt": dt, "ta": 1})
            return o.tolist()
        mod = type(o).__module__ or ""
        if mod.startswith("pandas"):
            if type(o).__name__ == "DataFrame":
                return self.to_plain(o.to_dict(orient="records"), depth + 1)
            if type(o).__name__ == "Series":
                return self.to_plain(o.tolist(), depth + 1)
        if isinstance(o, dict):
            return {str(k) if not isinstance(k, str) else k: self.to_plain(v, depth + 1) for k, v in o.items()}
        if isinstance(o, (list, tuple, set, frozenset, range)) or (hasattr(o, "__iter__") and hasattr(o, "__len__") and not isinstance(o, (str, bytes))):
            try:
                return [self.to_plain(x, depth + 1) for x in o]
            except TypeError:
                pass
        if hasattr(o, "tolist"):
            return o.tolist()
        if hasattr(o, "__dict__") and not isinstance(o, (types.ModuleType, type, types.FunctionType)):
            return {k: self.to_plain(v, depth + 1) for k, v in vars(o).items() if not k.startswith("_")}
        if isinstance(o, (str, int, float, bool)) or o is None:
            return o
        return o

    def op_ping(self, m):
        return "pong"

    def op_eval(self, m):
        ns = self.namespace(m.get("mod", 0), m.get("file"))
        src = m["code"]
        try:
            code = compile(src, "<krasl-repl>", "eval")
            return eval(code, ns)
        except SyntaxError:
            exec(compile(src, "<krasl-repl>", "exec"), ns)
            return None


class _Raw:
    """Already wire-encoded value (bypasses Host.enc)."""
    __slots__ = ("v",)

    def __init__(self, v):
        self.v = v


def _make_fn(params, body, loc_node):
    """Build `def __krasl_fn__(params): body` portably across Python versions."""
    tree = ast.parse("def __krasl_fn__(%s):\n    pass" % ", ".join(params))
    fdef = tree.body[0]
    fdef.body = body
    if loc_node is not None:
        ast.copy_location(fdef, loc_node)
        for a in fdef.args.args:
            ast.copy_location(a, loc_node)
    ast.fix_missing_locations(tree)
    return tree


class JsRef:
    """Proxy for a JavaScript (or Krasl / Lua / R) object living on the JS side."""
    __slots__ = ("_host", "_id", "_t", "_c", "_n", "_self", "__weakref__", "_counted")

    def __init__(self, host, jid, t=None, c=None, self_id=None, counted=True):
        object.__setattr__(self, "_host", host)
        object.__setattr__(self, "_id", jid)
        object.__setattr__(self, "_t", t)
        object.__setattr__(self, "_c", c)
        object.__setattr__(self, "_n", 1)
        object.__setattr__(self, "_self", self_id)
        object.__setattr__(self, "_counted", counted)

    def __del__(self):
        try:
            if self._counted:
                self._host.pending_release.append([self._id, self._n])
        except Exception:
            pass

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        return self._host.request({"op": "get", "ref": self._id, "name": name})

    def __setattr__(self, name, value):
        self._host.request({"op": "set", "ref": self._id, "name": name, "val": self._host.enc(value)})

    def __getitem__(self, key):
        return self._host.request({"op": "item", "ref": self._id, "key": self._host.enc(key)})

    def __setitem__(self, key, value):
        self._host.request({"op": "setitem", "ref": self._id, "key": self._host.enc(key), "val": self._host.enc(value)})

    def __call__(self, *args, **kw):
        msg = {"op": "call", "ref": self._id, "args": [self._host.enc(a) for a in args]}
        if kw:
            msg["kw"] = {k: self._host.enc(v) for k, v in kw.items()}
        if self._self is not None:
            msg["self"] = self._self
        return self._host.request(msg)

    def new(self, *args):
        return self._host.request({"op": "new", "ref": self._id, "args": [self._host.enc(a) for a in args]})

    def __len__(self):
        return self._host.request({"op": "len", "ref": self._id})

    def __iter__(self):
        it = self._host.request({"op": "iter", "ref": self._id})
        while True:
            chunk = self._host.request({"op": "next", "ref": it._id if isinstance(it, JsRef) else it, "n": 64})
            for x in chunk["items"]:
                yield x
            if chunk["done"]:
                return

    def __contains__(self, item):
        return self._host.request({"op": "has", "ref": self._id, "key": self._host.enc(item)})

    def __repr__(self):
        try:
            return self._host.request({"op": "repr", "ref": self._id})
        except Exception:
            return f"<JsRef {self._t} #{self._id}>"

    def __str__(self):
        return self._host.request({"op": "str", "ref": self._id})

    def __dir__(self):
        return self._host.request({"op": "dir", "ref": self._id})

    def __bool__(self):
        return True

    def to_py(self):
        """Deep-copy the JS object into plain Python data."""
        return self._host.request({"op": "topy", "ref": self._id})


# ---------------------------------------------------------------- transports
class SocketTransport:
    def __init__(self, port):
        import socket
        self.sock = socket.create_connection(("127.0.0.1", port))
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        # authenticate to the Node relay: it drops connections whose first line is not this token
        self.sock.sendall((os.environ.pop("KRASL_HOST_TOKEN", "") + "\n").encode("utf-8"))
        self.rf = self.sock.makefile("rb", buffering=1 << 16)
        self.loads = json.loads
        self.dumps = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode

    def send(self, msg):
        data = self.dumps(msg).encode("utf-8") + b"\n"
        self.sock.sendall(data)

    def recv(self):
        line = self.rf.readline()
        if not line:
            return None
        return self.loads(line)


class PipeTransport:
    """Length-prefixed frames over OS pipes (Windows named pipe or POSIX FIFOs).

    Node reads/writes these synchronously from its main thread, which makes a round trip
    several times cheaper than a socket + worker-thread relay.
    """

    def __init__(self, rfd, wfd):
        import struct
        self.r = os.fdopen(rfd, "rb", buffering=1 << 16)
        self.wfd = wfd
        self.pack = struct.Struct("<I").pack
        self.unpack = struct.Struct("<I").unpack
        self.loads = json.loads
        self.dumps = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode

    def send(self, msg):
        data = self.dumps(msg).encode("utf-8")
        buf = memoryview(self.pack(len(data)) + data)
        while buf:
            n = os.write(self.wfd, buf)
            buf = buf[n:]

    def recv(self):
        hdr = self.r.read(4)
        if len(hdr) < 4:
            return None
        (n,) = self.unpack(hdr)
        data = self.r.read(n)
        if len(data) < n:
            return None
        return self.loads(data)

    @staticmethod
    def windows(name):
        """Serve the named pipe Node connects to.

        The pipe is created with FILE_FLAG_FIRST_PIPE_INSTANCE (fails if someone else already
        owns the name) and PIPE_REJECT_REMOTE_CLIENTS. Both sides then prove themselves with
        per-process random tokens from the environment: Node sends KRASL_CLIENT_TOKEN first
        (a client that cannot is disconnected and the pipe waits for the next one), then the
        host answers with KRASL_HOST_TOKEN, which Node checks before trusting the pipe.
        """
        import _winapi, msvcrt, hmac, struct, ctypes
        client_token = os.environ.pop("KRASL_CLIENT_TOKEN", "").encode("utf-8")
        host_token = os.environ.pop("KRASL_HOST_TOKEN", "").encode("utf-8")
        first_instance = getattr(_winapi, "FILE_FLAG_FIRST_PIPE_INSTANCE", 0x00080000)
        reject_remote = 0x00000008  # PIPE_REJECT_REMOTE_CLIENTS
        h = _winapi.CreateNamedPipe(name, _winapi.PIPE_ACCESS_DUPLEX | first_instance, reject_remote,
                                    1, 1 << 16, 1 << 16, 0, _winapi.NULL)

        def read_exact(n):
            out = b""
            while len(out) < n:
                data, _ = _winapi.ReadFile(h, n - len(out))
                if not data:
                    raise OSError("pipe closed")
                out += data
            return out

        for _ in range(50):
            try:
                _winapi.ConnectNamedPipe(h, _winapi.NULL)
            except OSError as e:
                if getattr(e, "winerror", None) != 535:  # ERROR_PIPE_CONNECTED: client was quicker
                    raise
            try:
                (n,) = struct.unpack("<I", read_exact(4))
                ok = n == len(client_token) and hmac.compare_digest(read_exact(n), client_token)
            except OSError:
                ok = False
            if ok and client_token:
                _winapi.WriteFile(h, struct.pack("<I", len(host_token)) + host_token)
                break
            ctypes.windll.kernel32.DisconnectNamedPipe(ctypes.c_void_p(h))
        else:
            raise SystemExit("krasl: no authenticated client connected to the bridge pipe")
        fd = msvcrt.open_osfhandle(h, 0)
        return PipeTransport(fd, os.dup(fd))

    @staticmethod
    def fifos(to_py, from_py):
        rfd = os.open(to_py, os.O_RDONLY)
        wfd = os.open(from_py, os.O_WRONLY)
        return PipeTransport(rfd, wfd)


class _Writer(io.TextIOBase):
    def __init__(self, host, fd):
        self.host = host
        self.fd = fd

    def writable(self):
        return True

    def write(self, s):
        self.host.write_out(s, self.fd)
        return len(s)

    def flush(self):
        pass

    @property
    def encoding(self):
        return "utf-8"

    def isatty(self):
        return False

    def fileno(self):
        return 1 if self.fd == 1 else 2


def install_io(host):
    sys.stdout = _Writer(host, 1)
    sys.stderr = _Writer(host, 2)


class InProcTransport:
    """Used inside Pyodide: `roundtrip` and `notify` are synchronous JS functions."""

    def __init__(self, roundtrip, notify):
        self._rt = roundtrip
        self._notify = notify
        self.dumps = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode

    def roundtrip(self, msg):
        return json.loads(self._rt(self.dumps(msg)))

    def send(self, msg):
        self._notify(self.dumps(msg))


def start_inproc(roundtrip, notify):
    """Entry point for the browser runtime. Returns a JSON-in/JSON-out dispatcher."""
    host = Host(InProcTransport(roundtrip, notify))
    host.inproc = True
    install_io(host)
    builtins.__krasl_host__ = host
    dumps = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode

    def handle(text):
        return dumps(host.dispatch(json.loads(text)))
    return handle


def main():
    spec = sys.argv[-1]
    if spec.startswith("pipe:"):
        t = PipeTransport.windows(spec[5:])
    elif spec.startswith("fifo:"):
        a, b = spec[5:].split("|")
        t = PipeTransport.fifos(a, b)
    else:
        t = SocketTransport(int(spec))
    host = Host(t)
    install_io(host)
    sys.argv = [sys.argv[0]]
    builtins.__krasl_host__ = host
    try:
        host.serve()
    finally:
        try:
            host.flush_out()
        except Exception:
            pass
    os._exit(0)


if __name__ == "__main__":
    main()
