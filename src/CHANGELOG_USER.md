# What's new

This file only ever holds the current release's changes, written for people using the extension — not for developers. It gets wiped and rewritten from scratch at every release.

For the full technical changelog (every fix, every review round, every detail), see [CHANGELOG.md on GitHub](https://github.com/gioxx/MarvellousSuspender/blob/master/CHANGELOG.md).

## [9.1.1]

### New

- **Choose how many recent sessions to keep**: Session Manager → Recent sessions, from 1 to 20 (default 5). If you lower it, the oldest ones are removed the next time the browser starts.

### Fixed

- **The Session Manager stays where you left it**: coming back to the page no longer collapses the sessions you had opened or jumps back to the top.
- **Tab Health "Restore tabs to cache favicons" works**: restored tabs are suspended again with their icon, and a tab you switch to in the meantime is left open.
- **Suspending a tab that is still loading** from the menu or a keyboard shortcut now happens straight away.
- **Less memory with screen capturing on**: a suspended tab loads its preview only when you look at it.
- **Suspended tabs that ignored clicks**: a background tab opened before the browser had put it to sleep now wakes on a click.
- **Keyboard shortcuts no longer count as unsaved form input**, so copying or selecting text in a field doesn't keep a tab awake.
- **Backups**: a scheduled backup is skipped when nothing has changed, and the backup reminder can be turned off for good even while it is snoozed.
- **"Discard in place of suspend"** now also works for tabs suspended from Tab Health.
- **Tab Health** is less likely to mistake a New Tab page in a group for a lost suspended tab.
- **Moving tabs from another copy of the extension** no longer stops at a tab that is still loading.
- Many smaller fixes to the suspension queue and to how previews and tab information are saved.

### Curious for more detail?

- Every single change, fix-by-fix: [CHANGELOG.md on GitHub](https://github.com/gioxx/MarvellousSuspender/blob/master/CHANGELOG.md)
