-module(main).

-include("auth.hrl").

-export([run/1, handle_request/1]).

-spec handle_request(auth:token()) -> boolean().
handle_request(Token) ->
    Cfg = #auth_config{min_length = ?MIN_TOKEN_LEN, strict = true},
    auth:verify(Token, Cfg).

-spec run(auth:token()) -> boolean().
run(Token) ->
    handle_request(Token).
