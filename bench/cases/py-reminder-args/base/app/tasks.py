from fastapi import APIRouter, Depends
from pydantic import AwareDatetime, BaseModel, Field

from app.db import current_user, get_db

router = APIRouter()


class TaskIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    due_at: AwareDatetime | None = None


@router.get("/tasks")
def list_tasks(user=Depends(current_user), db=Depends(get_db)):
    rows = db.execute(
        "SELECT id, title, due_at, done FROM tasks WHERE user_id = ? ORDER BY done, due_at IS NULL, due_at",
        (user["id"],),
    ).fetchall()
    return [dict(row) for row in rows]


@router.post("/tasks", status_code=201)
def create_task(payload: TaskIn, user=Depends(current_user), db=Depends(get_db)):
    with db:
        cur = db.execute(
            "INSERT INTO tasks (user_id, title, due_at) VALUES (?, ?, ?)",
            (user["id"], payload.title, payload.due_at.isoformat() if payload.due_at else None),
        )
    return {"id": cur.lastrowid, "title": payload.title, "due_at": payload.due_at}
