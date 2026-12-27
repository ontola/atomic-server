# Back up to a folder

The desktop app can keep an encrypted copy of your drives in a folder, for example on an external disk.
You need no account and no server, for the backup or for getting it back.

## Set it up

1. Save your **secret** somewhere outside this computer. It is the only thing that opens the backup. Nobody can reset it for you.
2. Open **Settings > Backup folder** and press **Choose folder**.

The app makes a folder named `Atomic backup` there and starts right away.
After that it updates the backup every 15 minutes while the app is open and the folder can be reached.
**Back up now** does it at once.

All your drives are included, also new ones. Untick a drive to leave it out.
Its earlier backup stays in the folder.

When the disk is not connected, the app waits and goes on when the disk is back.

## What is in it

- Every page, table, document and chat of the drive, with its history.
- The files in the drive. For a drive that is hosted on a server, the app first downloads what is new and the files that are not on your computer yet.

An unchanged drive adds nothing to the folder. After a change only the change is written, and older data that a newer full copy replaces is removed.

Below each drive you see when it was last backed up, and what is missing if something is.
A drive that is not on this computer and has no server that the app can reach is not in the backup. The app names those drives.

The folder does not show the names of your drives, pages or files. Anyone can see how large the backup is and when it changed.

## Restore

1. Install the desktop app and sign in with your secret.
2. Open **Settings > Backup folder** and press **Restore from a folder**. Choose the folder, or the disk it is on.
3. Choose the drives and press **Restore**.

You can also restore on a computer that still has the drive.
Changes you made after the backup are kept. The backup and what is on your computer are merged.

## Good to know

- Something you delete in a drive also goes from the backup. It is a copy of your drives as they are now, not an archive of older versions.
- One folder can hold the backups of several computers and accounts. Computers with the same account that use one folder also exchange their changes through it.
- Don't rename, move or edit files inside `Atomic backup`. You can move or copy the folder as a whole.
- If the folder is emptied or replaced by an older copy, the next backup writes a full copy again.
- The history of one drive can take up to 1 GB in the backup, and one file up to 4 GB. The app says so when a drive is too large. A file that is too large is listed as missing.
- The phone app and the browser can't back up to a folder.
