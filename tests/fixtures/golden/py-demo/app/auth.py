__all__ = ["JwtAuth", "validate_format"]


def _private_check(token: str) -> bool:
    return len(token.strip()) > 0


def validate_format(
    token: str,
    min_length: int = 1,
) -> bool:
    return len(token) >= min_length and _private_check(token)


class JwtAuth:
    @staticmethod
    def is_non_empty(token: str) -> bool:
        return len(token) > 0

    def verify(
        self,
        token: str,
    ) -> bool:
        return self.is_non_empty(token) and validate_format(token)
