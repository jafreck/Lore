-module(auth).

-include("auth.hrl").

-export([verify/2]).
-export_type([token/0]).

-type token() :: binary().

-spec verify(token(), #auth_config{}) -> boolean().
verify(Token, #auth_config{min_length = MinLen, strict = Strict}) ->
    case validate_format(Token, MinLen) of
        true ->
            Strict orelse byte_size(Token) > 0;
        false ->
            false
    end.

-spec validate_format(token(), pos_integer()) -> boolean().
validate_format(Token, MinLen) when is_binary(Token) ->
    byte_size(Token) >= MinLen;
validate_format(_, _) ->
    false.
