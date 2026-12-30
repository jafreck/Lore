require_relative "auth"

class Entry
  def self.handle_request(token)
    JwtAuth.verify(token)
  end

  def self.run(token)
    handle_request(token)
  end
end
