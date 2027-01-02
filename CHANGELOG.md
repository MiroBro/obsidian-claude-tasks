# Changelog

## 2027-01-02

- **Fixed: slow Reader when a conversation has large subagents.** The agent strip read every unfinished agent's conversation from the start. It now reads only the beginning and the end, and fills in the tool counts in the background.
- **Fixed: slow start when reopening a long conversation.** The recap of the last exchange is now read from the end of the conversation file instead of reading the whole file.
- Added: each of Claude's answers in the Reader shows its time (and the date, if it is not from today).

## 2027-01-01

- **Fixed: slow or blank Reader in long conversations.** It read the whole conversation file each time it opened, which froze Obsidian, and failed above about 537 MB. It now reads only the last 20 messages, and "Show earlier messages" loads 20 more.
- **Fixed: the same problem with subagent conversations.**
- Changed: the message numbers in the Reader count the loaded messages only.
- Settings moved to `config.json`, so updates no longer overwrite them.
