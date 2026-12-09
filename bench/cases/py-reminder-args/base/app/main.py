from fastapi import FastAPI

from app.tasks import router as tasks_router

app = FastAPI(title="Taskbox")
app.include_router(tasks_router)


@app.get("/health")
def health():
    return {"ok": True}
