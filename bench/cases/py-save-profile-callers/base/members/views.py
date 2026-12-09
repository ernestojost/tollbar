from flask import flash, g, redirect, render_template, request, url_for

from members import bp, login_required
from members.profile import save_profile


@bp.get("/settings")
@login_required
def settings():
    return render_template("settings.html", member=g.user)


@bp.post("/settings/profile")
@login_required
def update_profile():
    if save_profile(g.user["id"], request.form):
        flash("Profile saved.", "success")
    else:
        flash("Please check the fields and try again.", "error")
    return redirect(url_for("members.settings"))
