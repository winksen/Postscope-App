# Recovery

`npm run drill:recovery` builds a throwaway encrypted store and exercises backup, restore to a clean folder, a key
rotation that stops part way, and a corrupted record. The test suite runs a small version of it.

## Declared objectives

| Objective | Value | Meaning |
|---|---|---|
| RPO | the backup interval you choose (24 hours suggested) | Everything written after the last backup is lost when the volume is lost. |
| RTO | 15 minutes for the reference dataset | From a verified backup to a restored data folder. Detection, provisioning a host and copying the backup are not included. |

## Measured

3 projects of 200 records, Intel Core Ultra 5 125U, Windows, Node v22.23.2, local disk.

| Exercise | Time | Result |
|---|---:|---|
| Backup | 3.8 s | 600 records |
| Restore to a clean folder | 5.5 s | 600 records; the one written after the backup is lost |
| Interrupted key rotation, then finished | 6.7 s | every record readable with the new key alone |
| Corrupt record: find, quarantine, put back from backup | 2.3 s | store checks clean |

A restore on your hardware, with your data size and storage, will differ. Run the drill there and time a real restore.

## When recovery is not possible

| Case | What you can do |
|---|---|
| The encryption key is lost | Encrypted records and fields cannot be read, from the store or from any backup. Keep keys apart from backups and test that you can fetch them. |
| No backup, record file damaged | Quarantine it. Ask the person who saved the collection to upload it again. |
| Database damaged and no backup | Records remain as files but lose their project history. Restore is the supported path. |
| Backup fails verification | Use the previous backup. Do not edit a manifest to make it pass. |
| Rotation stopped part way | Keep both keys configured and run `library encrypt` again. |
