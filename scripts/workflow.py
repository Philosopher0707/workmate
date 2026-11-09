"""The work plan as a graph (plan/workflow.json): what is ready, what waits, and on what.

Usage: workflow.py next | list | show ID | start ID | done ID | block ID REASON | graph
A node is ready when every dependency is done and it is not done itself. A ready node whose
gate is not approved is listed as waiting for the owner. Status changes are written back
with the date.
"""
import datetime
import json
import pathlib
import sys

PATH = pathlib.Path(__file__).resolve().parent.parent / "plan" / "workflow.json"


def load():
    return json.loads(PATH.read_text())


def save(plan):
    PATH.write_text(json.dumps(plan, indent=2, ensure_ascii=False) + "\n")


def by_id(plan):
    return {n["id"]: n for n in plan["nodes"]}


def ready(plan):
    nodes = by_id(plan)
    out = []
    for n in plan["nodes"]:
        if n["status"] in ("done",):
            continue
        if all(nodes[d]["status"] == "done" for d in n["deps"]):
            out.append(n)
    return out


def gate_ok(plan, n):
    return plan["gates"].get(n.get("gate", ""), {}).get("approved", False)


def gate_note(plan, n):
    # An unknown gate is not approved (fail closed) and must not crash `next`.
    return plan["gates"].get(n.get("gate", ""), {}).get("note", "gate not defined in plan/workflow.json")


def main(argv):
    plan = load()
    nodes = by_id(plan)
    cmd = argv[1] if len(argv) > 1 else "next"
    today = datetime.date.today().isoformat()
    if cmd == "next":
        r = ready(plan)
        if not r:
            print("nothing ready: every node is done or waits on another")
        for n in r:
            mark = "GO  " if gate_ok(plan, n) else f"ASK owner ({n['gate']}: {gate_note(plan, n)})"
            print(f"[{n['status']}] {n['id']}: {n['title']}  -> {mark}")
    elif cmd == "list":
        for n in plan["nodes"]:
            print(f"{n['status']:12} {n['id']:24} deps={','.join(n['deps']) or '-'}  gate={n['gate']}")
    elif cmd == "show":
        n = nodes[argv[2]]
        print(json.dumps(n, indent=2, ensure_ascii=False))
        print("common checks:", *plan["common_checks"], sep="\n  - ")
    elif cmd in ("start", "done", "block"):
        n = nodes[argv[2]]
        if cmd != "block" and not all(nodes[d]["status"] == "done" for d in n["deps"]):
            sys.exit(f"{n['id']} waits on: {[d for d in n['deps'] if nodes[d]['status'] != 'done']}")
        n["status"] = {"start": "in_progress", "done": "done", "block": "blocked"}[cmd]
        n.setdefault("log", []).append(f"{today} {cmd}" + (f": {' '.join(argv[3:])}" if cmd == "block" else ""))
        save(plan)
        print(f"{n['id']} -> {n['status']}")
    elif cmd == "graph":
        print("```mermaid\ngraph TD")
        for n in plan["nodes"]:
            label = n["title"].replace('"', "'")
            print(f'  {n["id"].replace("-", "_")}["{label}<br/>({n["status"]}, gate: {n["gate"]})"]')
            for d in n["deps"]:
                print(f'  {d.replace("-", "_")} --> {n["id"].replace("-", "_")}')
        print("```")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv)
