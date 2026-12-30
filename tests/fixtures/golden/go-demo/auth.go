package goldengo

type AuthProvider interface {
	Verify(token string) bool
}

type JwtAuth struct{}

func (JwtAuth) Verify(token string) bool {
	return validateFormat(token)
}

func validateFormat(token string) bool {
	return len(token) > 0
}
