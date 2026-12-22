# Android app 1.2 patch (build 3)

`solvit-app-1.2.patch` upgrades the Solvit SMS Sender Android app from version 1.1 (build 2) to 1.2 (build 3). It is written against the `smssender` project as supplied (`smssender.zip`), which is not stored in this repository.

## What it changes

- **Sends the real call length.** The app already read the call duration from the phone's call log but never sent it, so the dashboard stored 0 seconds for every call. It now sends the duration on answered incoming calls and on connected calls. This is what lets the "minimum return call length" setting work.
- **Reports its own version** (build number and name) with every event. The Calls Not Returned panel uses this to show, per agent, whether they are on the latest app.
- **No longer loses events when offline.** A call event that cannot be delivered (no data, server asleep, server error) is queued with WorkManager and resent with its original time once the phone is online. Previously a failed send was only written to the log. The retry worker already existed in the project but was never used.
- Bumps `versionCode` to 3 and `versionName` to "1.2".

The server needs no change beyond this repository's migration `20261222T1100_agent_app_version_and_unreturned_periods.sql`, which is already part of the same pull request.

## Applying it

From inside the extracted `smssender` folder:

```bash
patch -p1 < path/to/solvit-app-1.2.patch
```

(or `git apply --whitespace=nowarn path/to/solvit-app-1.2.patch` if the folder is a git checkout). The patch preserves the project's Windows line endings. Four files change: `app/build.gradle.kts`, `SolvitService.kt`, `EventRequest.java` and `EventWorker.kt`.

## Not yet compiled or tested on a handset

The patch was prepared without an Android SDK, so it has **not been compiled**. It was checked by applying it to the original sources and reading the result, nothing more. Before rolling out:

1. Open the patched project in Android Studio and build a release APK. Fix any compile error the build reports.
2. Install it on one test phone, make an answered call and a missed call, and confirm on the dashboard that the agent shows "Latest app v1.2".
3. Confirm the duration looks right. On some phones the call log's duration for an outgoing call may include ringing time; check an outgoing call you let ring and hang up before it is answered.
4. Put the phone in airplane mode, make a call, switch airplane mode off, and confirm the event arrives with the right time.
5. Then install on the other agents' phones. The dashboard shows who is still on an older build.

The "Latest agent app build" setting in Master Settings defaults to 3. Raise it whenever you release a newer build.
