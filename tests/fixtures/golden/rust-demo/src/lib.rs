pub mod auth;

use auth::{AuthProvider, JwtAuth};

pub fn handle_request(auth: &JwtAuth, token: &str) -> bool {
    auth.verify(token)
}

pub fn run(token: &str) -> bool {
    let auth = JwtAuth;
    handle_request(&auth, token)
}
