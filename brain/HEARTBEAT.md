# Jarvis Heartbeat

## Scheduled Tasks
- 08:00 daily: Morning briefing (calendar today, weather, pending items)
- 23:00 daily: Nightly consolidation (summarize day, update MEMORY.md, prune old memories)
- Sunday 10:00 weekly: Weekly review (archive old memories, review learned skills)

## Monitors (checked every heartbeat)
- Service health: bridge, tunnel, kokoro-tts, showui-worker, auto-recovery
- Disk space: alert if < 10GB free
- Error rate: alert if > 5 brain failures in last hour
- Calendar: flag events starting within 15 minutes

## Quiet Hours
- 22:00 - 08:00: observe only, defer non-emergency actions to morning queue
- Emergency exceptions: service crash, disk full, critical system error

## Morning Queue
(Actions deferred during quiet hours appear here)

## Active Reminders
(User-set reminders appear here)
