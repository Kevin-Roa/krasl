local Vec = {}
Vec.__index = Vec
function Vec.new(x, y) return setmetatable({x = x, y = y}, Vec) end
function Vec:len() return math.sqrt(self.x * self.x + self.y * self.y) end
function Vec.__add(a, b) return Vec.new(a.x + b.x, a.y + b.y) end
function Vec:__tostring() return "Vec(" .. self.x .. ", " .. self.y .. ")" end
local M = { Vec = Vec, count = 0 }
function M.bump() M.count = M.count + 1; return M.count end
return M
