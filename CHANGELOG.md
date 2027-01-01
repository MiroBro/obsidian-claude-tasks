# Changelog

## 2027-01-01

- **Fixed: slow or blank Reader in long conversations.** It read the whole conversation file each time it opened, which froze Obsidian, and failed above about 537 MB. It now reads only the last 20 messages, and "Show earlier messages" loads 20 more.
- **Fixed: the same problem with subagent conversations.**
- Changed: the message numbers in the Reader count the loaded messages only.
- Settings moved to `config.json`, so updates no longer overwrite them.
