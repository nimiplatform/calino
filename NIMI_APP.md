# Calino

Calino is a local-first, privacy-focused calendar for Nimi Desktop and Hosted Web. Manage events, recurring series, tasks, and daily journal entries across Month, Week, 3-Day, Day, Agenda, and Year views, import or export standard `.ics` files, parse natural-language schedules with the Nimi AI Schedule Assistant, and optionally back up your calendar workspace to your Nimi PC.

## First steps

1. Open Calino to start using your local calendar immediately—no sign-in is required for Guest Preview. You can dismiss or explore the welcome dialog with sample data, create events with the `+` button or `C` shortcut, and switch views at any time.
2. Open **AI Assistant** from the header toolbar to type a natural-language schedule request (for example, `"Tomorrow 3pm-4:30pm Product roadmap review, remind 15m before"`) and review the parsed title, date, time, recurrence, location, and reminder before confirming to save it to your calendar.
3. Switch to the **Plan & Digest** tab in the AI Assistant to stream a daily or weekly overview that highlights busy blocks, flags overlapping conflicts, and recommends focus-time slots.
4. To back up or restore your calendars, events, and categories on your Nimi PC, open **Settings -> Data** and choose **Back up to Nimi PC** or **Restore from Nimi PC**.

## Models and configuration

AI routing and credentials are managed by Nimi Center on your Nimi PC. Calino never asks for third-party API keys for the Nimi AI Schedule Assistant.

- **AI Schedule Assistant (`planner`, required for AI actions):** Parses natural-language event descriptions into structured calendar fields and generates streaming daily/weekly digests, conflict checks, and focus-time suggestions.

## Data handling and storage

- **Guest Preview (before connecting Nimi):** Calendars, events, tasks, journal entries, and settings are stored locally in your browser (`localStorage` and IndexedDB) and are **not** synced to your Nimi PC. You can export `.ics` files locally at any time.
- **Nimi PC Calendar Backup & Sync (when connected):** Uses Nimi Runtime managed storage (`scope.client.storage`) under your connected Nimi account. Snapshots over the JSON size limit automatically spill over to Runtime `assets` with SHA-256 integrity metadata.
- **Explicit on-demand backup & restore:** Local calendar data is never silently overwritten or merged when connecting to Nimi. You decide explicitly in **Settings -> Data** when to back up to or restore from your Nimi PC.
- **Restored calendars** stay separate from your local calendar. Signing out, losing access or changing accounts hides the previous account’s calendar and cancels AI requests. If Calino can’t identify the account, a restore and any edits to it last only for this session. Back up to Nimi PC before closing or reloading, then restore from that account when you return.

## Known limitations

- **Static carrier CalDAV CORS:** In Nimi Desktop (`managed-web`) and Hosted Web (`web`), Calino runs as a static client without an external Docker CORS proxy. Direct CalDAV servers require server-side CORS support or a user-configured proxy URL; local calendars, `.ics` import/export, Nimi AI Schedule Assistant, and Nimi PC Backup work without any external proxy.
- **Separate Desktop and Web partitions:** Nimi Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Runtime storage partitions. Use `.ics` export/import to move copies manually between partitions.
- **Foreground AI streams:** AI parsing and schedule digests stream inside the active window and can be cancelled at any time.

## Help and source

- Adapted Nimi fork: https://github.com/nimiplatform/calino
- Upstream Calino project (MIT): https://github.com/Ivan-Malinovski/calino
- Issue tracker and support: https://github.com/nimiplatform/calino/issues
