"""Translate the core's Serde fields at the native boundary."""

import json
import os
from collections.abc import Callable, Sequence
from dataclasses import fields, is_dataclass
from functools import cache
from typing import Any, TypeVar, cast, get_args, get_origin

from . import _native
from .models import SymbolCandidate, UnitRecord

T = TypeVar("T")
_Decoder = Callable[[Any], object]


def _camel(name: str) -> str:
    head, *tail = name.split("_")
    return head + "".join(word.capitalize() for word in tail)


def decoder(model: type[T]) -> Callable[[object], T]:
    # Only the native JSON boundary relies on the reflected field types.
    return cast(Callable[[object], T], _decoder(model))


def _build_decoder(model: object) -> _Decoder:
    args = get_args(model)
    if get_origin(model) is list:
        item = _decoder(args[0])
        return lambda values: [item(value) for value in values]
    if type(None) in args:
        inner = _decoder(args[0])
        return lambda value: None if value is None else inner(value)
    if isinstance(model, type) and is_dataclass(model):
        plan = [(_camel(f.name), f.name, _decoder(f.type)) for f in fields(model)]
        return lambda obj: model(**{name: read(obj[key]) for key, name, read in plan if key in obj})
    return lambda value: value


# Cache the field mapping once, including for large scans.
_decoder: Callable[[object], _Decoder] = cache(_build_decoder)


class LoreError(Exception):
    """A native Lore error or an invalid argument to the binding."""

    def __init__(self, message: str, code: str = "INVALID_ARGUMENT") -> None:
        super().__init__(message)
        self.code = code
        self.candidates: list[SymbolCandidate] = []
        self.failed_units: list[UnitRecord] = []


class AmbiguousSymbolError(LoreError):
    """Use a candidate's ID, path or kind to disambiguate the symbol."""


class IndexingError(LoreError):
    """One or more units failed strict indexing."""


class SchemaError(LoreError):
    """The database is missing or incompatible."""


class CancelledError(LoreError):
    """Indexing was cancelled."""


def call(fn: Callable[..., T], *args: object) -> T:
    try:
        return fn(*args)
    except _native.NativeError as exc:
        info = json.loads(str(exc))
        cls = {
            "AMBIGUOUS_SYMBOL": AmbiguousSymbolError,
            "INDEXING_FAILED": IndexingError,
            "SCHEMA_INCOMPATIBLE": SchemaError,
            "CANCELLED": CancelledError,
        }.get(info["code"], LoreError)
        error = cls(info["message"], info["code"])
        error.candidates = decoder(list[SymbolCandidate])(info.get("candidates", []))
        error.failed_units = decoder(list[UnitRecord])(info.get("failedUnits", []))
        raise error from None
    finally:
        # A retained traceback must not pin a bound method's native snapshot.
        del fn


def _json_default(value: Any) -> object:
    if isinstance(value, Sequence) and not isinstance(
        value, (str, bytes, bytearray, memoryview, os.PathLike)
    ):
        return list(value)
    return os.fspath(value)


def encode(value: object) -> str:
    try:
        return json.dumps(value, default=_json_default, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise LoreError(str(exc)) from exc
