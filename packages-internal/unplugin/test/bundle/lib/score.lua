local M = {}
function M.grade(n)
  if n >= 90 then return "A" elseif n >= 50 then return "C" else return "F" end
end
return M
