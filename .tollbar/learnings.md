# tollbar learnings

False alarms tollbar must not flag again. They're read on every review: edit or delete them by hand.

- ignore rule `js-inner-html` in `tools/request-eval.mjs`: the eval cases hold made-up buggy code as strings on purpose
