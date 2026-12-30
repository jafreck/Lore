package goldengo

func HandleRequest(auth JwtAuth, token string) bool {
	return auth.Verify(token)
}

func VerifyWithProvider(provider AuthProvider, token string) bool {
	return provider.Verify(token)
}

func Run(token string) bool {
	var auth JwtAuth
	return HandleRequest(auth, token)
}
