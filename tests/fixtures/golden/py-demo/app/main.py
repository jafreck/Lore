from app.auth import JwtAuth


def handle_request(
    auth: JwtAuth,
    token: str,
) -> bool:
    return auth.verify(token)


def run(token: str) -> bool:
    auth = JwtAuth()
    return handle_request(auth, token)
