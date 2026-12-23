"""Submit a Discord question without reading conversation history."""
import subprocess
import sys
import time
import pyatspi as at
from controls import scan, CALL_ROLES


class SubmissionError(Exception):
    pass


def inspect():
    editors, sends = [], []
    def visit(node):
        role = node.getRole()
        if role not in (*CALL_ROLES, at.ROLE_ENTRY, at.ROLE_TEXT, at.ROLE_PARAGRAPH, at.ROLE_SECTION):
            return
        state = node.getState()
        if not state.contains(at.STATE_SHOWING) or not state.contains(at.STATE_ENABLED):
            return
        if role in CALL_ROLES and node.name.strip().casefold() in ('send message', 'send prompt', 'send'):
            sends.append(node)
        # Chromium marks nested paragraphs editable too. Only the composer takes focus.
        if state.contains(at.STATE_EDITABLE) and state.contains(at.STATE_FOCUSABLE):
            editors.append(node)
    state = scan('status', visit)
    if state != 'idle':
        raise SubmissionError('call' if state == 'active' else 'page')
    return editors, sends


def draft(node):
    # Chromium represents text descendants as embedded object characters.
    if node.childCount:
        return ''.join(draft(node[i]) for i in range(node.childCount))
    if node.getRole() == at.ROLE_STATIC:
        # Chromium exposes CSS placeholder text as a non-editable static
        # sibling of the empty line. Never ignore the same text typed by a user.
        if node.name == 'Send a message' and not node.getState().contains(at.STATE_EDITABLE):
            return ''
        return node.name
    return node.queryText().getText(0, -1).strip('\n')


def submit(prompt):
    editors, _ = inspect()
    if len(editors) != 1:
        raise SubmissionError('editor')
    editor = editors[0]
    if draft(editor).strip():
        raise SubmissionError('draft')
    if not editor.queryComponent().grabFocus():
        raise SubmissionError('focus')
    time.sleep(.1)
    if not editor.getState().contains(at.STATE_FOCUSED):
        raise SubmissionError('focus')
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
    # Wait for the page to enable Send. Never paste or click twice.
    deadline = time.monotonic() + 5
    while True:
        editors, sends = inspect()
        if len(editors) != 1:
            raise SubmissionError('editor')
        value = draft(editors[0]).strip()
        if value and value != prompt:
            raise SubmissionError('mismatch')
        if len(sends) > 1:
            raise SubmissionError('send')
        if value and sends:
            break
        if time.monotonic() >= deadline:
            raise SubmissionError('send' if value else 'paste')
        time.sleep(.2)
    if not sends[0].queryAction().doAction(0):
        raise SubmissionError('send')
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        time.sleep(.3)
        editors, _ = inspect()
        if len(editors) == 1 and not draft(editors[0]).strip():
            return
    raise SubmissionError('unconfirmed')


if __name__ == '__main__':
    try:
        submit(sys.stdin.read())
    except SubmissionError as exc:
        print(str(exc))
        sys.exit(1)
