"""Run the Vani service:  python run.py   (or: uvicorn vani.app:app)

Port: $PORT when set (Railway and most PaaS inject it), else 8080 —
the VM-local default every local script (start_vani.sh, vani_ctl.sh,
vani_status.py, the panel's arm-call curl) is built around.
"""
import os

import uvicorn

if __name__ == "__main__":
    uvicorn.run(
        "vani.app:app",
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "8080")),
        log_level="info",
    )
