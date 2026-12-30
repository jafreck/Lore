package com.example.golden

fun handleRequest(auth: JwtAuth, token: String): Boolean = auth.verify(token)

fun run(token: String): Boolean = handleRequest(JwtAuth(), token)
