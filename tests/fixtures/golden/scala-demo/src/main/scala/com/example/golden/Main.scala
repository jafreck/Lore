package com.example.golden

object Main {
  def handleRequest(auth: JwtAuth, token: String): Boolean = auth.verify(token)

  def run(token: String): Boolean = handleRequest(new JwtAuth(), token)
}
