print("Hello, NodeMCU!")


tmr.create():alarm(1000, tmr.ALARM_AUTO, function(t)
    print("System running: " .. tmr.time() .. "s")
end)