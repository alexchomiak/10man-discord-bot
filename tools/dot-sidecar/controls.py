"""Operate only the configured Dot's visible call controls."""
import os
import sys
from urllib.parse import urlsplit
import pyatspi as at

CALL_ROLES = (at.ROLE_PUSH_BUTTON, at.ROLE_TOGGLE_BUTTON)

def scan(action, visit=None):
    buttons = {}
    target = os.getenv('DOT_NAME', 'Bubbles').strip().casefold()
    matched = False
    documents = 0
    stack = [(at.Registry.getDesktop(0), False)]
    budget = 6000
    while stack:
        node, inside = stack.pop()
        if node is None:
            continue
        budget -= 1
        if node.childCount > budget:
            return 'ambiguous'
        role = node.getRole()
        if role == at.ROLE_DOCUMENT_WEB:
            doc = node.queryDocument()
            uri = urlsplit(doc.getAttributeValue('URI') or doc.getAttributeValue('DocURL') or '')
            if uri.scheme != 'https' or uri.hostname != 'chatgpt.com' or not (uri.path == '/dots' or uri.path.startswith('/dots/')):
                continue
            documents += 1
            inside = True
        if inside and visit:
            visit(node)
        if inside and role in (at.ROLE_HEADING, *CALL_ROLES, at.ROLE_LINK, at.ROLE_STATIC):
            label = node.name.strip().casefold()
            if target and label == target and node.getState().contains(at.STATE_SHOWING):
                matched = True
            if role in CALL_ROLES and label in ('start call', 'end call', 'hang up', 'leave call', 'disconnect call'):
                state = node.getState()
                if state.contains(at.STATE_SHOWING) and state.contains(at.STATE_ENABLED):
                    buttons.setdefault('start' if label == 'start call' else 'end', []).append(node)
        stack.extend((node[i],inside) for i in range(node.childCount))
    if documents > 1 or len(buttons) > 1:
        return 'ambiguous'
    if not documents:
        return 'missing-page'
    if not matched:
        return 'missing-name'
    if not buttons:
        return 'missing-button'
    key, hits = next(iter(buttons.items()))
    if len(hits) != 1:
        return 'ambiguous'
    if action == key:
        return 'clicked' if hits[0].queryAction().doAction(0) else 'unavailable'
    return 'idle' if key == 'start' else 'active'

if __name__ == '__main__':
    print(scan(sys.argv[1]))
