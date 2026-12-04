class SessionNotFound(Exception):
    pass


class SessionCompleted(Exception):
    pass


class ReactionMismatch(Exception):
    """A support reaction whose decision_id names the session's held decision but whose support is another one."""
