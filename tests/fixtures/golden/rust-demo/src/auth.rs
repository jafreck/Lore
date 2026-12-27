pub trait AuthProvider {
    fn verify(&self, token: &str) -> bool;
}

pub struct JwtAuth;

impl AuthProvider for JwtAuth {
    fn verify(&self, token: &str) -> bool {
        validate_format(token)
    }
}

pub fn validate_format(token: &str) -> bool {
    !token.is_empty()
}
