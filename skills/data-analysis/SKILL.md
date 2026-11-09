---
name: data-analysis
description: Analyse CSV, Excel or JSON data in the workspace and produce tables, charts and a written summary. Use when the user gives a data file or asks for numbers, trends, comparisons or a chart.
---
# Data analysis

1. **Look first.** `list_files` and `read_file` the first lines of each data file. Note columns, types, units,
   row count, date range, and obvious quality problems (blanks, duplicates, mixed units).
2. **Pick the tool.** Check what exists: `bash` → `python3 -c "import pandas, matplotlib"`. If pandas is missing,
   use Python's `csv` module, or ask before installing anything.
3. **Write a script, not a one-liner.** Save `analysis/analyse.py` that loads the data, cleans it (say what you
   dropped and why), computes the requested figures, and writes outputs to `analysis/` (CSV tables, PNG charts).
   Run it with `bash`; read the exit status and output; fix and re-run until it succeeds.
4. **Check the numbers.** Re-derive one or two headline figures a second way (a different grouping, a manual
   sum). If they disagree, find out why before reporting.
5. **Report.** Write `analysis/report.html` (or `.md`) with the headline findings first, the charts, a table of
   key figures, the method, and the data caveats. `present_files` it and summarise in the answer.

Charts: one message per chart, labelled axes with units, readable without colour alone.
