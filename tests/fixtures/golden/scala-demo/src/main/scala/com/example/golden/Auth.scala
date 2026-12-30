package com.example.golden

trait AuthProvider {
  def verify(token: String): Boolean
}

class JwtAuth extends AuthProvider {
  override def verify(token: String): Boolean = validateFormat(token)

  private def validateFormat(token: String): Boolean = token.nonEmpty
}
