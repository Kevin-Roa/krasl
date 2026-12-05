# Krasl R host: serves the Krasl bridge protocol from a real R process, so every CRAN
# package works normally. Protocol: one JSON document per line over a TCP socket
# (see krasl_host.py for the full description). The first line sent is the per-process
# token from KRASL_HOST_TOKEN, which the Node relay checks before trusting the connection.

local({
  args <- commandArgs(trailingOnly = TRUE)
  port <- as.integer(args[length(args)])

  if (!requireNamespace("jsonlite", quietly = TRUE)) {
    lib <- Sys.getenv("R_LIBS_USER")
    if (nzchar(lib)) dir.create(lib, recursive = TRUE, showWarnings = FALSE)
    message("krasl: installing the 'jsonlite' R package (one-time setup)...")
    utils::install.packages("jsonlite", lib = if (nzchar(lib)) lib else .libPaths()[1],
                            repos = "https://cloud.r-project.org", quiet = TRUE)
    if (nzchar(lib)) .libPaths(c(lib, .libPaths()))
  }

  con <- tryCatch(
    socketConnection(host = "127.0.0.1", port = port, blocking = TRUE, open = "r+b",
                     timeout = 1e7, options = "no-delay"),
    error = function(e) socketConnection(host = "127.0.0.1", port = port, blocking = TRUE,
                                         open = "r+b", timeout = 1e7))
  # authenticate to the relay: it drops connections whose first line is not this token
  token <- Sys.getenv("KRASL_HOST_TOKEN")
  Sys.unsetenv("KRASL_HOST_TOKEN")
  writeChar(paste0(token, "\n"), con, eos = NULL, useBytes = TRUE)
  flush(con)

  K <- new.env()
  K$con <- con
  K$handles <- new.env(hash = TRUE)
  K$next_hid <- 1L
  K$next_req <- 1L
  K$pending_release <- list()
  K$modules <- new.env(hash = TRUE)
  K$blocks <- new.env(hash = TRUE)
  K$js_cache <- new.env(hash = TRUE)
  K$cap <- NULL

  NULLV <- NA # JSON null inside wire structures

  # ------------------------------------------------------------- output capture
  # R's stdout is diverted (once, permanently) into a text connection; new complete lines
  # are forwarded to Krasl before every outgoing message so output ordering is preserved.
  K$sent <- 0L
  cap_open <- function() {
    K$cap <- textConnection(NULL, "w")
    sink(K$cap, type = "output")
    K$sent <- 0L
  }
  out_flush <- function(final = FALSE) {
    if (is.null(K$cap)) return(invisible())
    if (final || K$sent > 2000L) {
      sink(type = "output")
      lines <- textConnectionValue(K$cap)
      close(K$cap)
      K$cap <- NULL
      if (length(lines) > K$sent) raw_send(list(op = "out", fd = 1L, data = paste0(paste(lines[(K$sent + 1L):length(lines)], collapse = "\n"), "\n")))
      if (!final) cap_open()
      return(invisible())
    }
    lines <- textConnectionValue(K$cap)
    n <- length(lines)
    if (n > K$sent) {
      raw_send(list(op = "out", fd = 1L, data = paste0(paste(lines[(K$sent + 1L):n], collapse = "\n"), "\n")))
      K$sent <- n
    }
  }

  # ------------------------------------------------------------- JSON writer
  # A lean serializer for wire structures (jsonlite::toJSON costs ~175us per small message;
  # this is ~10x faster for typical bridge traffic). Lists marked I() are arrays, named
  # lists are objects, length-1 atomics are scalars, longer atomics are arrays.
  SPECIAL_CHARS <- "[\"\\\\\001-\037\177]"
  json_str <- function(s) {
    out <- paste0("\"", s, "\"")
    bad <- grepl(SPECIAL_CHARS, s, useBytes = TRUE)
    if (any(bad)) out[bad] <- vapply(s[bad], function(v) as.character(jsonlite::toJSON(v, auto_unbox = TRUE)), "")
    out[is.na(s)] <- "null"
    out
  }
  json_num <- function(x) {
    if (is.integer(x)) { s <- as.character(x); s[is.na(x)] <- "null"; return(s) }
    s <- sprintf("%.15g", x)
    bad <- !is.na(x) & as.numeric(s) != x
    if (any(bad)) s[bad] <- sprintf("%.17g", x[bad])
    s[is.na(x)] <- "null"
    s
  }
  to_json <- function(x) {
    if (is.null(x)) return("null")
    if (inherits(x, "json")) return(as.character(x))
    if (is.list(x)) {
      nm <- names(x)
      if (is.null(nm)) {
        if (!length(x)) return("[]")
        return(paste0("[", paste(vapply(x, to_json, "", USE.NAMES = FALSE), collapse = ","), "]"))
      }
      if (!length(x)) return("{}")
      return(paste0("{", paste0(json_str(nm), ":", vapply(x, to_json, "", USE.NAMES = FALSE), collapse = ","), "}"))
    }
    if (is.logical(x)) v <- ifelse(is.na(x), "null", ifelse(x, "true", "false"))
    else if (is.numeric(x)) v <- json_num(x)
    else if (is.character(x)) v <- json_str(enc2utf8(x))
    else v <- json_str(as.character(x))
    if (length(x) == 1 && !inherits(x, "AsIs")) return(v)
    paste0("[", paste(v, collapse = ","), "]")
  }

  # ------------------------------------------------------------- transport
  raw_send <- function(msg) {
    if (length(K$pending_release)) {
      msg$rel <- I(lapply(K$pending_release, function(p) I(c(p[[1]], p[[2]]))))
      K$pending_release <- list()
    }
    writeChar(paste0(to_json(msg), "\n"), con, eos = NULL, useBytes = TRUE)
    flush(con)
  }
  send <- function(msg) {
    out_flush()
    raw_send(msg)
  }
  recv <- function() {
    line <- readLines(con, n = 1L, encoding = "UTF-8", warn = FALSE)
    if (!length(line)) { out_flush(final = TRUE); quit(save = "no", status = 0) }
    jsonlite::fromJSON(line, simplifyVector = FALSE)
  }

  # ------------------------------------------------------------- handles
  make_ref <- function(x, kind = NULL) {
    if (is.environment(x)) {
      for (k in ls(K$handles, all.names = TRUE)) {
        h <- get(k, envir = K$handles)
        if (identical(h$obj, x)) {
          h$n <- h$n + 1L
          assign(k, h, envir = K$handles)
          return(ref_obj(as.integer(k), x, kind))
        }
      }
    }
    id <- K$next_hid
    K$next_hid <- id + 1L
    assign(as.character(id), list(obj = x, n = 1L), envir = K$handles)
    ref_obj(id, x, kind)
  }
  ref_obj <- function(id, x, kind) {
    if (is.null(kind)) {
      kind <- if (is.function(x)) "f" else if (is.environment(x) && isNamespace(x)) "m" else "o"
    }
    cls <- class(x)[1]
    list(`$r` = id, o = "r", t = cls, c = is.function(x) || inherits(x, "krasl_dotted"), k = kind)
  }
  get_obj <- function(id) {
    key <- as.character(id)
    if (!exists(key, envir = K$handles, inherits = FALSE)) stop("stale R object reference")
    get(key, envir = K$handles)$obj
  }
  release <- function(items) {
    for (it in items) {
      key <- as.character(it[[1]])
      if (exists(key, envir = K$handles, inherits = FALSE)) {
        h <- get(key, envir = K$handles)
        h$n <- h$n - as.integer(it[[2]])
        if (h$n <= 0) rm(list = key, envir = K$handles) else assign(key, h, envir = K$handles)
      }
    }
  }

  # ------------------------------------------------------------- encoding R -> wire
  enc_num <- function(x) {
    if (all(is.finite(x) | is.na(x)) || is.integer(x)) return(x)
    lapply(x, function(v) {
      if (is.na(v) && !is.nan(v)) NULLV
      else if (is.nan(v)) list(`$f` = "nan")
      else if (is.infinite(v)) list(`$f` = if (v > 0) "inf" else "-inf")
      else v
    })
  }
  enc <- function(x, depth = 0L) {
    if (is.null(x)) return(NULLV)
    if (inherits(x, "krasl_js")) return(list(`$r` = attr(x, "krasl_id"), o = "js"))
    if (is.function(x) && !is.null(attr(x, "krasl_id"))) return(list(`$r` = attr(x, "krasl_id"), o = "js"))
    if (inherits(x, "json")) return(x)
    if (is.function(x) || is.environment(x) || isS4(x) || is.language(x) || is.symbol(x)) return(make_ref(x))
    if (inherits(x, "Date") && length(x) == 1) return(list(`$date` = format(x, "%Y-%m-%dT00:00:00.000Z")))
    if (inherits(x, "POSIXct") && length(x) == 1) return(list(`$date` = format(x, "%Y-%m-%dT%H:%M:%OS3Z", tz = "UTC")))
    if (is.factor(x)) x <- as.character(x)
    if (!is.null(attr(x, "class")) && !inherits(x, c("AsIs", "noquote"))) return(make_ref(x))
    if (is.atomic(x)) {
      if (!is.null(dim(x))) return(make_ref(x))
      if (is.raw(x)) return(list(`$b` = jsonlite::base64_enc(x), dt = "u1"))
      if (is.complex(x)) x <- as.character(x)
      nm <- names(x)
      if (is.double(x)) x <- enc_num(x)
      if (!is.null(nm)) {
        lst <- as.list(x)
        names(lst) <- nm
        return(enc_named(lst, depth))
      }
      if (length(x) == 0) return(I(list()))
      if (is.list(x)) return(if (length(x) == 1) I(x) else x)
      if (length(x) == 1) {
        if (is.na(x)) return(NULLV)
        return(x)
      }
      return(x)
    }
    if (is.list(x)) {
      if (depth > 100L) return(make_ref(x))
      nm <- names(x)
      if (is.null(nm) || all(nm == "")) {
        out <- lapply(x, enc, depth = depth + 1L)
        return(I(out))
      }
      return(enc_named(x, depth))
    }
    make_ref(x)
  }
  enc_named <- function(x, depth) {
    nm <- names(x)
    out <- lapply(x, enc, depth = depth + 1L)
    names(out) <- nm
    if (any(startsWith(nm, "$"))) return(list(`$d` = out))
    if (length(out) == 0) return(structure(list(), names = character(0)))
    out
  }

  # ------------------------------------------------------------- decoding wire -> R
  dec <- function(x) {
    if (is.null(x)) return(NULL)
    if (!is.list(x)) return(x)
    nm <- names(x)
    if (!is.null(nm) && length(nm) > 0 && startsWith(nm[1], "$")) {
      k <- nm[1]
      if (k == "$r") {
        if (identical(x$o, "r")) return(get_obj(x$`$r`))
        return(js_ref(x))
      }
      if (k == "$f") return(switch(x$`$f`, nan = NaN, inf = Inf, `-inf` = -Inf))
      if (k == "$i") return(as.numeric(x$`$i`))
      if (k == "$b") {
        raw <- jsonlite::base64_dec(x$`$b`)
        dt <- if (is.null(x$dt)) "u1" else x$dt
        if (dt == "u1" && is.null(x$ta)) return(raw)
        size <- c(f8 = 8, f4 = 4, i4 = 4, i2 = 2, i1 = 1, u4 = 4, u2 = 2, u1 = 1)[[dt]]
        what <- if (startsWith(dt, "f")) "double" else "integer"
        return(readBin(raw, what = what, size = size, n = length(raw) / size, signed = !startsWith(dt, "u") || size >= 4, endian = "little"))
      }
      if (k == "$s") return(simplify(lapply(x$`$s`, dec)))
      if (k == "$m") { out <- lapply(x$`$m`, function(p) dec(p[[2]])); names(out) <- vapply(x$`$m`, function(p) as.character(p[[1]]), ""); return(out) }
      if (k == "$d") return(lapply(x$`$d`, dec))
      if (k == "$date") return(as.POSIXct(sub("Z$", "", x$`$date`), format = "%Y-%m-%dT%H:%M:%OS", tz = "UTC"))
      if (k == "$u") return(NULL)
      if (k == "$sl") return(NULL)
    }
    if (is.null(nm)) return(simplify(lapply(x, dec)))
    out <- lapply(x, dec)
    out
  }
  # JS arrays of scalars become atomic vectors (R's natural data structure)
  simplify <- function(items) {
    n <- length(items)
    if (n == 0) return(list())
    scalar <- vapply(items, function(i) is.null(i) || (is.atomic(i) && length(i) == 1 && is.null(names(i)) && !is.raw(i)), TRUE)
    if (!all(scalar)) return(items)
    nonnull <- items[!vapply(items, is.null, TRUE)]
    if (!length(nonnull)) return(rep(NA, n))
    if (all(vapply(nonnull, is.numeric, TRUE))) return(vapply(items, function(i) if (is.null(i)) NA_real_ else as.numeric(i), 0))
    if (all(vapply(nonnull, is.character, TRUE))) return(vapply(items, function(i) if (is.null(i)) NA_character_ else i, ""))
    if (all(vapply(nonnull, is.logical, TRUE))) return(vapply(items, function(i) if (is.null(i)) NA else i, TRUE))
    items
  }

  # ------------------------------------------------------------- JS objects seen from R
  js_ref <- function(x) {
    id <- x$`$r`
    self <- x$self
    callable <- isTRUE(x$c) || identical(x$c, 1L) || identical(x$c, 1)
    if (callable) {
      f <- function(...) {
        a <- list(...)
        nms <- names(a)
        msg <- list(op = "call", ref = id)
        if (is.null(nms)) {
          msg$args <- I(lapply(a, enc))
        } else {
          pos <- a[nms == ""]
          kw <- a[nms != ""]
          msg$args <- I(lapply(pos, enc))
          if (length(kw)) msg$kw <- lapply(kw, enc)
        }
        if (!is.null(self)) msg$self <- self
        request(msg)
      }
      attr(f, "krasl_id") <- id
      e <- environment(f)
      reg.finalizer(e, function(e) { K$pending_release[[length(K$pending_release) + 1]] <- list(id, 1L) })
      return(f)
    }
    e <- new.env()
    e$id <- id
    reg.finalizer(e, function(e) { K$pending_release[[length(K$pending_release) + 1]] <- list(id, 1L) })
    structure(e, class = "krasl_js", krasl_id = id)
  }

  # ------------------------------------------------------------- requests
  request <- function(msg) {
    rid <- K$next_req
    K$next_req <- rid + 1L
    msg$id <- rid
    send(msg)
    repeat {
      m <- recv()
      if (!is.null(m$rel)) release(m$rel)
      if (!is.null(m$re)) {
        if (!is.null(m$err)) stop(structure(class = c("krasl_js_error", "error", "condition"),
                                            list(message = paste0(m$err$type, ": ", m$err$msg), call = NULL)))
        return(dec(m$ok))
      }
      handle(m)
    }
  }

  ops <- new.env()

  handle <- function(m) {
    rid <- m$id
    fn <- get0(m$op, envir = ops, inherits = FALSE)
    res <- tryCatch(
      withCallingHandlers(
        list(ok = enc(fn(m))),
        warning = function(w) { message("Warning: ", conditionMessage(w)); invokeRestart("muffleWarning") }
      ),
      error = function(e) {
        call <- conditionCall(e)
        list(err = list(type = class(e)[1], msg = conditionMessage(e),
                        tb = if (!is.null(call)) paste("in", paste(deparse(call), collapse = " ")) else NULLV,
                        ref = make_ref(e)))
      })
    if (!is.null(rid)) {
      res$re <- rid
      send(res)
    }
  }

  # ------------------------------------------------------------- module namespaces
  module_env <- function(mod, file = NULL) {
    key <- as.character(mod)
    if (exists(key, envir = K$modules, inherits = FALSE)) return(get(key, envir = K$modules))
    e <- new.env(parent = globalenv())
    if (!is.null(file)) assign(".krasl_file", file, envir = e)
    assign(key, e, envir = K$modules)
    e
  }

  parse_code <- function(code, file, line) {
    pad <- if (!is.null(line) && line > 1) paste(rep("\n", line - 1), collapse = "") else ""
    src <- paste0(pad, code)
    parse(text = src, keep.source = TRUE, srcfile = srcfilecopy(if (is.null(file)) "<krasl>" else file, src))
  }

  eval_seq <- function(exprs, env) {
    res <- NULL
    for (e in exprs) res <- eval(e, env)
    res
  }

  ops$exec <- function(m) {
    key <- paste(m$mod, m$blk, sep = ":")
    env0 <- module_env(m$mod, m$file)
    blk <- get0(key, envir = K$blocks, inherits = FALSE)
    if (is.null(blk)) {
      ins <- unlist(m$ins)
      if (is.null(ins)) ins <- character(0)
      outs <- unlist(m$outs)
      if (is.null(outs)) outs <- character(0)
      exprs <- parse_code(m$code, m$file, m$ln)
      fnbody <- NULL
      if (identical(m$mode, "fn") && length(outs) == 0) {
        # run as a real R function so return() works and locals stay local
        f <- eval(call("function", as.pairlist(setNames(rep(list(quote(expr = )), length(ins)), ins)),
                       as.call(c(as.name("{"), as.list(exprs)))), env0)
        fnbody <- f
      }
      blk <- list(exprs = exprs, mode = m$mode, ins = ins, outs = outs, fn = fnbody)
      assign(key, blk, envir = K$blocks)
    }
    vals <- lapply(m$vals, dec)
    if (!is.null(blk$fn)) {
      return(list(r = do.call(blk$fn, vals)))
    }
    env <- if (identical(blk$mode, "mod")) env0 else new.env(parent = env0)
    for (i in seq_along(blk$ins)) {
      v <- vals[[i]]
      if (is.null(v)) assign(blk$ins[[i]], NULL, envir = env) else assign(blk$ins[[i]], v, envir = env)
    }
    res <- eval_seq(blk$exprs, env)
    out <- list(r = res)
    if (length(blk$outs)) {
      o <- lapply(blk$outs, function(n) get0(n, envir = env, inherits = FALSE))
      names(o) <- blk$outs
      out$o <- o
      out$o <- lapply(o, function(v) if (is.null(v)) NULL else v)
    }
    out
  }

  ops$import <- function(m) {
    env <- module_env(m$mod, m$file)
    spec <- m$spec
    alias <- m$alias
    names_ <- m$names
    if (grepl("[/\\\\]|\\.[Rr]$", spec)) {
      base <- if (!is.null(m$file)) dirname(m$file) else getwd()
      path <- if (grepl("^([A-Za-z]:)?[/\\\\]", spec)) spec else file.path(base, spec)
      ns <- new.env(parent = globalenv())
      sys.source(path, envir = ns, keep.source = TRUE)
      bind <- if (is.null(alias)) sub("\\.[Rr]$", "", basename(spec)) else alias
    } else {
      suppressPackageStartupMessages(library(spec, character.only = TRUE))
      ns <- asNamespace(spec)
      bind <- if (is.null(alias)) spec else alias
    }
    assign(bind, ns, envir = env)
    if (!is.null(names_)) {
      out <- list()
      for (p in names_) {
        v <- get(p[[1]], envir = ns)
        assign(p[[2]], v, envir = env)
        out[[p[[2]]]] <- v
      }
      if (!is.null(alias)) out[[alias]] <- ns
      return(lapply(out, function(v) v))
    }
    ns
  }
  make_ref_json <- function(x) structure(as.character(jsonlite::toJSON(make_ref(x), auto_unbox = TRUE)), class = "json")

  dotted <- function(env, prefix) structure(list(env = env, prefix = prefix), class = "krasl_dotted")

  resolve_dotted <- function(o) {
    if (inherits(o, "krasl_dotted")) get(o$prefix, envir = o$env) else o
  }

  ops$get <- function(m) {
    o <- get_obj(m$ref)
    name <- m$name
    if (inherits(o, "krasl_dotted")) {
      full <- paste0(o$prefix, ".", name)
      if (exists(full, envir = o$env)) return(get(full, envir = o$env))
      return(make_ref_json(dotted(o$env, full)))
    }
    if (is.environment(o)) {
      if (exists(name, envir = o)) return(get(name, envir = o))
      if (length(grep(paste0("^", gsub(".", "\\.", name, fixed = TRUE), "\\."), ls(o, all.names = TRUE))) ||
          (isNamespace(o) && length(grep(paste0("^", name, "\\."), getNamespaceExports(o)))) ||
          identical(o, baseenv()) || identical(o, globalenv())) {
        return(make_ref_json(dotted(o, name)))
      }
      stop(sprintf("object '%s' not found", name))
    }
    if (is.list(o) || isS4(o) || is.data.frame(o)) {
      if (isS4(o)) return(methods::slot(o, name))
      return(o[[name]])
    }
    attr(o, name)
  }
  ops$set <- function(m) {
    o <- get_obj(m$ref)
    v <- dec(m$val)
    if (is.environment(o)) assign(m$name, v, envir = o)
    else stop("cannot set attributes on immutable R values; modify a copy instead")
    NULLV
  }
  ops$has <- function(m) {
    o <- get_obj(m$ref)
    if (is.environment(o)) exists(m$name, envir = o) else m$name %in% names(o)
  }
  r_index <- function(key) if (is.numeric(key)) key + 1 else key
  ops$item <- function(m) {
    o <- resolve_dotted(get_obj(m$ref))
    key <- dec(m$key)
    if (is.environment(o)) return(get(key, envir = o))
    if (is.data.frame(o) && is.character(key)) return(o[[key]])
    if (is.matrix(o) && is.numeric(key)) return(o[key + 1, ])
    if (is.list(o)) return(o[[r_index(key)]])
    o[[r_index(key)]]
  }
  ops$setitem <- function(m) {
    o <- get_obj(m$ref)
    if (is.environment(o)) assign(dec(m$key), dec(m$val), envir = o) else stop("R values are immutable from Krasl; use an environment")
    NULLV
  }
  ops$call <- function(m) {
    f <- resolve_dotted(get_obj(m$ref))
    args <- lapply(m$args, dec)
    if (!is.null(m$kw)) args <- c(args, lapply(m$kw, dec))
    do.call(f, args)
  }
  show_obj <- function(o) paste(utils::capture.output(print(o)), collapse = "\n")
  ops$repr <- function(m) show_obj(resolve_dotted(get_obj(m$ref)))
  ops$str <- function(m) {
    o <- resolve_dotted(get_obj(m$ref))
    if (is.character(o) && length(o) == 1) o else show_obj(o)
  }
  ops$dir <- function(m) {
    o <- get_obj(m$ref)
    I(if (is.environment(o)) ls(o) else as.character(names(o)))
  }
  ops$len <- function(m) {
    o <- get_obj(m$ref)
    if (is.data.frame(o)) nrow(o) else length(o)
  }
  ops$bool <- function(m) { o <- get_obj(m$ref); isTRUE(as.logical(o)) || (length(o) > 0 && !is.logical(o)) }
  ops$iter <- function(m) {
    o <- get_obj(m$ref)
    it <- new.env()
    it$obj <- if (is.data.frame(o)) lapply(seq_len(nrow(o)), function(i) as.list(o[i, , drop = FALSE])) else as.list(o)
    it$pos <- 0L
    make_ref_json(it)
  }
  ops$`next` <- function(m) {
    it <- get_obj(m$ref)
    n <- if (is.null(m$n)) 64L else as.integer(m$n)
    total <- length(it$obj)
    from <- it$pos + 1L
    to <- min(total, it$pos + n)
    items <- if (from <= to) it$obj[from:to] else list()
    it$pos <- to
    list(items = I(lapply(items, enc)), done = to >= total) -> r
    structure(as.character(jsonlite::toJSON(r, auto_unbox = TRUE, null = "null", na = "null", digits = NA, json_verbatim = TRUE, force = TRUE)), class = "json")
  }
  BINOPS <- list(add = `+`, sub = `-`, mul = `*`, truediv = `/`, mod = `%%`, pow = `^`, floordiv = `%/%`)
  ops$binop <- function(m) BINOPS[[m$fn]](dec(m$a), dec(m$b))
  ops$unop <- function(m) -dec(m$a)
  ops$eq <- function(m) isTRUE(all.equal(dec(m$a), dec(m$b), check.attributes = FALSE))
  ops$contains <- function(m) { o <- get_obj(m$ref); k <- dec(m$key); if (is.environment(o)) exists(k, envir = o) else (k %in% o || k %in% names(o)) }
  ops$isinst <- function(m) { T <- dec(m$b); inherits(dec(m$a), if (is.character(T)) T else class(T)) }
  ops$tojs <- function(m) {
    o <- resolve_dotted(get_obj(m$ref))
    if (is.data.frame(o)) return(jsonlite::toJSON(o, dataframe = "rows", na = "null", digits = NA, POSIXt = "ISO8601"))
    if (is.matrix(o)) return(jsonlite::toJSON(o, matrix = "rowmajor", na = "null", digits = NA))
    if (is.environment(o)) return(jsonlite::toJSON(as.list(o), auto_unbox = TRUE, na = "null", digits = NA, force = TRUE))
    jsonlite::toJSON(unclass(o), auto_unbox = TRUE, na = "null", digits = NA, force = TRUE)
  }
  ops$eval <- function(m) {
    env <- module_env(if (is.null(m$mod)) 0 else m$mod, m$file)
    eval_seq(parse(text = m$code), env)
  }
  ops$del <- function(m) { o <- get_obj(m$ref); if (is.environment(o)) rm(list = m$name, envir = o); NULLV }
  ops$ping <- function(m) "pong"

  # S3 methods so JS objects behave naturally inside R code
  assign("$.krasl_js", function(x, name) request(list(op = "get", ref = attr(x, "krasl_id"), name = name)), envir = globalenv())
  assign("[[.krasl_js", function(x, i, ...) request(list(op = "item", ref = attr(x, "krasl_id"), key = enc(i))), envir = globalenv())
  assign("$<-.krasl_js", function(x, name, value) { request(list(op = "set", ref = attr(x, "krasl_id"), name = name, val = enc(value))); x }, envir = globalenv())
  assign("print.krasl_js", function(x, ...) { cat(request(list(op = "repr", ref = attr(x, "krasl_id"))), "\n"); invisible(x) }, envir = globalenv())
  assign("length.krasl_js", function(x) request(list(op = "len", ref = attr(x, "krasl_id"))), envir = globalenv())
  assign("as.list.krasl_js", function(x, ...) request(list(op = "topy", ref = attr(x, "krasl_id"))), envir = globalenv())

  # ------------------------------------------------------------- main loop
  cap_open()
  repeat {
    m <- recv()
    if (!is.null(m$rel)) release(m$rel)
    if (!is.null(m$op)) handle(m)
  }
})
