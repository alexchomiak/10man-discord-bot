"""Submit a Discord question without reading conversation history."""
import subprocess
import sys
import time
import pyatspi as at
from controls import scan, CALL_ROLES


def inspect():
    editors, sends = [], []
    def visit(node):
        role = node.getRole()
        if role not in (*CALL_ROLES, at.ROLE_ENTRY, at.ROLE_TEXT, at.ROLE_PARAGRAPH):
            return
        state = node.getState()
        if not state.contains(at.STATE_SHOWING) or not state.contains(at.STATE_ENABLED):
            return
        if role in CALL_ROLES and node.name.strip().casefold() in ('send message', 'send prompt', 'send'):
            sends.append(node)
        if state.contains(at.STATE_EDITABLE) and role in (at.ROLE_ENTRY, at.ROLE_TEXT, at.ROLE_PARAGRAPH):
            editors.append(node)
    if scan('status', visit) != 'idle':
        raise RuntimeError('Dot unavailable')
    return editors, sends


def draft(node):
    # Chromium represents text descendants as embedded object characters.
    if node.childCount:
        return ''.join(draft(node[i]) for i in range(node.childCount))
    if node.getRole() == at.ROLE_STATIC:
        return node.name
    return node.queryText().getText(0, -1).strip('\n')


def submit(prompt):
    editors, _ = inspect()
    if len(editors) != 1:
        raise RuntimeError('Expected one editor')
    editor = editors[0]
    if draft(editor).strip():
        raise RuntimeError('Draft exists')
    if not editor.queryComponent().grabFocus():
        raise RuntimeError('Cannot focus editor')
    time.sleep(.1)
    if not editor.getState().contains(at.STATE_FOCUSED):
        raise RuntimeError('Editor lost focus')
    clip = subprocess.Popen(['xclip', '-selection', 'clipboard', '-quiet'], stdin=subprocess.PIPE,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        clip.stdin.write(prompt.encode())
        clip.stdin.close()
        time.sleep(.1)
        subprocess.run(['xdotool', 'key', 'ctrl+v'], check=True, timeout=2)
        time.sleep(.35)
    finally:
        clip.terminate()
        clip.wait()
    editors, sends = inspect()
    if len(editors) != 1 or draft(editors[0]).strip() != prompt or len(sends) != 1:
        raise RuntimeError('Ambiguous send')
    if not sends[0].queryAction().doAction(0):
        raise RuntimeError('Could not send')
    time.sleep(.4)
    editors, _ = inspect()
    if len(editors) != 1 or draft(editors[0]).strip():
        raise RuntimeError('Submission unconfirmed')


if __name__ == '__main__':
    submit(sys.stdin.read())
