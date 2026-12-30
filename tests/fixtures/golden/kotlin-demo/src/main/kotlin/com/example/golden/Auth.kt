package com.example.golden

interface AuthProvider {
    fun verify(token: String): Boolean
}

class JwtAuth : AuthProvider {
    override fun verify(token: String): Boolean = validateFormat(token)

    private fun validateFormat(token: String): Boolean = token.isNotEmpty()
}
