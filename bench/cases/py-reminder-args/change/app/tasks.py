from fastapi import APIRouter, Depends, HTTPException
from pydantic import AwareDatetime, BaseModel, Field

from app.db import current_user, get_db
from app.reminders import schedule_reminder

router = APIRouter()


class TaskIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    due_at: AwareDatetime | None = None
    remind: bool = False


@router.get("/tasks")
def list_tasks(user=Depends(current_user), db=Depends(get_db)):
    rows = db.execute(
        "SELECT id, title, due_at, done FROM tasks WHERE user_id = ? ORDER BY done, due_at IS NULL, due_at",
        (user["id"],),
    ).fetchall()
    return [dict(row) for row in rows]


@router.post("/tasks", status_code=201)
def create_task(payload: TaskIn, user=Depends(current_user), db=Depends(get_db)):
    if payload.remind and payload.due_at is None:
        raise HTTPException(status_code=422, detail="Set a due date to get a reminder")
    with db:
        cur = db.execute(
            "INSERT INTO tasks (user_id, title, due_at) VALUES (?, ?, ?)",
            (user["id"], payload.title, payload.due_at.isoformat() if payload.due_at else None),
        )
    task_id = cur.lastrowid
    if payload.remind:
        schedule_reminder(user["id"], f"Reminder: {payload.title}", payload.due_at)
    return {"id": task_id, "title": payload.title, "due_at": payload.due_at, "remind": payload.remind}
