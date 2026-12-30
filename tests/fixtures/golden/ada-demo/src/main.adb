with Auth;

procedure Main is
   function Handle_Request (Token : String) return Boolean is
      Cfg : constant Auth.Auth_Config := (Min_Length => 4, Strict => True);
   begin
      return Auth.Verify (Token, Cfg);
   end Handle_Request;

   Ok : Boolean;
begin
   Ok := Handle_Request ("secret-token");
end Main;
