"""Writing trades up: notes, tags, ratings, setups, mistakes, their history, screenshots and daily notes."""

from __future__ import annotations

import re
from datetime import date

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, field_validator

from app import auth
from app.shots import MAX_BYTES, TYPES, ShotError, ShotStore
from app.store import MAX_TAGS, JournalStore, clean_name

TRADE_KEY = re.compile(r"^([1-9]\d{0,18}):([1-9]\d{0,18})$")
MAX_BULK = 2000


def _tags(value: list[str]) -> list[str]:
    tags = []
    for raw in value:
        tag = " ".join(raw.strip().lower().split())[:32].strip()
        if tag and tag not in tags:
            tags.append(tag)
    return tags[:MAX_TAGS]


def _mistakes(value: list[str] | None) -> list[str] | None:
    if value is None:
        return None
    return list(dict.fromkeys(name for name in map(clean_name, value) if name))[:20]


class WriteUp(BaseModel):
    tags: list[str] = Field(default_factory=list)
    rating: int | None = None
    setup: str | None = None
    mistakes: list[str] | None = None

    @field_validator("tags")
    @classmethod
    def clean_tags(cls, value: list[str]) -> list[str]:
        return _tags(value)

    @field_validator("rating")
    @classmethod
    def check_rating(cls, value: int | None) -> int | None:
        if value is not None and value not in (1, 2, 3, 4, 5):
            raise ValueError("rating must be from 1 to 5")
        return value

    @field_validator("setup")
    @classmethod
    def clean_setup(cls, value: str | None) -> str | None:
        return None if value is None else clean_name(value)

    @field_validator("mistakes")
    @classmethod
    def clean_mistakes(cls, value: list[str] | None) -> list[str] | None:
        return _mistakes(value)


class NoteIn(WriteUp):
    note: str = ""

    @field_validator("note")
    @classmethod
    def clip_note(cls, value: str) -> str:
        return value[:8000]


class BulkIn(WriteUp):
    keys: list[str]


class DayIn(BaseModel):
    plan: str = ""
    review: str = ""


class ChoiceIn(BaseModel):
    kind: str
    name: str


def make_router(store: JournalStore, shots: ShotStore) -> APIRouter:
    router = APIRouter()

    def trade(request: Request, login: int, position_id: int) -> str:
        if not auth.allowed(request.state.user, login):
            raise HTTPException(status_code=403, detail="Not your account")
        if login <= 0 or position_id <= 0:
            raise HTTPException(status_code=400, detail="Invalid trade")
        return f"{login}:{position_id}"

    def shot(request: Request, name: str) -> str:
        key = shots.trade_of(name)
        if key is None or not auth.allowed(request.state.user, int(key.split(":")[0])):
            raise HTTPException(status_code=404, detail="Not found")
        return key

    @router.post("/api/notes/bulk")
    def bulk(body: BulkIn, request: Request) -> dict:
        keys = list(dict.fromkeys(body.keys))
        if not keys or len(keys) > MAX_BULK:
            raise HTTPException(status_code=400, detail=f"Choose between 1 and {MAX_BULK} trades")
        for key in keys:
            match = TRADE_KEY.match(key)
            if not match:
                raise HTTPException(status_code=400, detail="Invalid trade")
            trade(request, int(match[1]), int(match[2]))
        if not (body.tags or body.rating or body.setup or body.mistakes):
            raise HTTPException(status_code=400, detail="Choose something to add first")
        try:
            return {"saved": store.bulk(keys, body.tags, body.rating, body.setup or None, body.mistakes or [])}
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))

    @router.put("/api/notes/{login}/{position_id}")
    def save_note(login: int, position_id: int, body: NoteIn, request: Request) -> dict:
        return store.upsert(trade(request, login, position_id), body.note, body.tags, body.rating, body.setup, body.mistakes)

    @router.get("/api/notes/{login}/{position_id}/history")
    def note_history(login: int, position_id: int, request: Request) -> dict:
        return {"versions": store.history(trade(request, login, position_id))}

    @router.post("/api/shots/{login}/{position_id}")
    async def add_shot(login: int, position_id: int, request: Request) -> dict:
        """The image is the request body."""
        key = trade(request, login, position_id)
        blob = bytearray()
        async for part in request.stream():
            blob += part
            if len(blob) > MAX_BYTES:
                raise HTTPException(status_code=400, detail="That image is over 10 MB")
        try:
            return {"shots": shots.add(key, bytes(blob))}
        except ShotError as error:
            raise HTTPException(status_code=400, detail=str(error))

    @router.get("/api/shots/{name}")
    def get_shot(name: str, request: Request) -> FileResponse:
        shot(request, name)
        path = shots.folder / name
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Not found")
        return FileResponse(path, media_type=TYPES[name.rsplit(".", 1)[1]], headers={"Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff"})

    @router.delete("/api/shots/{name}")
    def remove_shot(name: str, request: Request) -> dict:
        shot(request, name)
        return {"shots": shots.remove(name)}

    @router.get("/api/days")
    def days(request: Request) -> dict:
        return {"days": store.days(request.state.user["id"])}

    @router.put("/api/days/{day}")
    def save_day(day: str, body: DayIn, request: Request) -> dict:
        try:
            valid = date.fromisoformat(day).isoformat() == day
        except ValueError:
            valid = False
        if not valid:
            raise HTTPException(status_code=400, detail="Invalid day")
        return store.save_day(request.state.user["id"], day, body.plan[:8000], body.review[:8000])

    def admin(request: Request) -> None:
        if not request.state.user.get("admin"):
            raise HTTPException(status_code=403, detail="Only an admin can change the lists")

    @router.post("/api/choices")
    def add_choice(body: ChoiceIn, request: Request) -> dict:
        admin(request)
        try:
            return {"choices": store.add_choice(body.kind, body.name)}
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))

    @router.post("/api/choices/remove")
    def remove_choice(body: ChoiceIn, request: Request) -> dict:
        admin(request)
        return {"choices": store.remove_choice(body.kind, body.name)}

    return router
