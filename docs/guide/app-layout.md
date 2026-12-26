# App Layout

VarLens has a clean, functional layout with five main areas. This page explains what each part of the interface does.

![VarLens app layout with labeled regions](/screenshots/app-layout.png)

## Title Bar (Top)

The top bar provides navigation and context at a glance (numbers match the callouts in the screenshot):

| # | Element | Description |
|---|---------|-------------|
| 1 | **Sidebar toggle** | Collapse or expand the case list sidebar |
| 2 | **Case indicator** | Shows the active case name and status icons — click to open case metadata |
| 3 | **Case / Cohort toggle** | Switch between single-case and cohort analysis modes |
| 4 | **Database picker** | Shows the current database file; click to switch or create databases |
| 5 | **Settings gear** | Access Database Overview, External Links, Custom Tags, and reset options |

When you open another database, VarLens first saves what you were typing and asks about an unapplied
ACMG draft. If something could not be saved, it lists the fields and their cases: choose **Stay
here** to look at them, or **Open anyway** to give them up. The window does not accept input until the
other database is shown. While an import, an export or a deletion is running, VarLens stays in the
current database and says what is running. If opening takes long, for example because a network drive or a PostgreSQL
server does not answer, choose **Cancel** to go on in the current database.

What was still running for the first database ends there and changes nothing in the other one. If an
import of several samples stops this way, VarLens names the samples to check in the first database.

**Delete file from disk** in the list of recent databases removes a database that is not open. If
VarLens is still finishing work on that file, for example a large cohort search, the deletion waits
for that and the window shows that it is running. Until it is over, the file cannot be opened. If the
file could not be deleted, the window stays and says why.

If the open database is on a network drive and the drive stops answering, a notice appears above the
table after a few seconds. Until the drive answers again, nothing can be loaded or saved, and text
that you typed stays in its field. VarLens then goes on by itself; save the text again. You do not
have to wait: choose **Open another database**. If a save was already on its way, VarLens may not know
whether it reached the file, and says so.

If you quit or close the window while something is not saved yet, VarLens waits a few seconds and
then asks. Choose **Back to VarLens** to look at it, or **Quit anyway** to give it up. As soon as
everything is saved, the question disappears and VarLens quits by itself.

A save that was refused is not tried again by itself, for example when another program kept a
table of the PostgreSQL server locked for more than 5 seconds. The text is still in its field: go
back, click into the field and leave it again.

VarLens also asks when something is still running, and quits by itself when that is done. If you
choose **Quit anyway**:

- An import is cancelled. Files that are done stay; the one it is at is not imported.
- An export writes no file, and an association analysis ends without a result.
- A deletion of cases stops. Cases that are not deleted yet stay in the database.
- A deletion of a database file may not take place. Look in the folder whether the file is gone.
- A password change or encryption is done completely or not at all. If the new password does not open
  the database next time, use the old one.

A few things to know when a drive does not answer:

- If VarLens reports that a file was not deleted, it is not deleted later either. If the drive had
  already begun, the message says that the deletion may still be finished. The same holds for an
  export that you cancel at its very end.
- If the notice stays although the drive is back, quit and start VarLens again.
- After you quit, a VarLens process can stay in the list of running programs, because the operating
  system does not end a program that waits for a drive. It does nothing more to your data. It
  disappears when the drive answers again; otherwise, disconnect the drive or restart the computer.

Click the **VarLens** title text to return to the home screen.

## Sidebar (Left)

The sidebar lists all imported cases. Click a case to load its variants into the table. The sidebar is resizable by dragging its right edge, and can be collapsed with the toggle button.

- **+ button** — Import new cases (single file, multiple files, folder, or ZIP)
- **Case list** — Each entry shows the case name; right-click for context menu
- **Search** — Filter cases by name

## Content Area (Center)

The main content area displays either the [Variant Table](../features/variant-table.md) (in Case mode) or the [Cohort Table](../features/cohort-analysis.md) (in Cohort mode). Above the table sits the [filter toolbar](../features/filtering.md) with search, quick filters, and action buttons.

## Detail Panels (Right)

Clicking a table row opens the [Variant Details Panel](../features/variant-details.md) as a slide-in drawer from the right. The [Filter Drawer](../features/filtering.md#filter-drawer) also opens from the right when you click the Filters button.

## Status Bar (Bottom)

![VarLens status bar with labeled elements](/screenshots/status-bar.png)

The status bar at the bottom provides information and quick links:

| Icon | Description |
|------|-------------|
| **VarLens vX.X.X** | Current version (click for detailed version info) |
| **Wi-Fi icon** | Network status — green when online (API enrichment available), grey when offline |
| **GitHub icon** | Open the VarLens GitHub repository |
| **License icon** | View the MIT license |
| **Shield icon** | Disclaimer status — green check when acknowledged |
| **? icon** | Open the FAQ |
| **Console icon** | Toggle the log viewer (badge shows error count) |
