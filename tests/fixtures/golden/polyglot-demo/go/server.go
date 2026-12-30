package polyglot

func Serve(token string) bool {
	return checkToken(token)
}

func checkToken(token string) bool {
	return len(token) > 0
}
