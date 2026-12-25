# schedule.mjs

Write `schedule.mjs` in this folder, an ES module without dependencies. All times are UTC. It exports three functions.

## parse(expression)

Reads a schedule of five fields separated by one or more spaces or tabs: minute (0 to 59), hour (0 to 23), day of the month (1 to 31), month (1 to 12) and day of the week (0 to 7, where both 0 and 7 are Sunday). Space around the expression is ignored.

A field is a list of one or more parts separated by commas. A part is one of:

- `*`, every value
- `a`, one value
- `a-b`, a range that includes both ends
- `*/n`, `a-b/n` or `a/n`, every n-th value from the start of the range. `a/n` runs from `a` to the largest value of the field. For the day of the week that largest value is 6.

Months can be written `JAN` to `DEC` and weekdays `SUN` to `SAT`, in capital or small letters, also in ranges. The day of the month can also be `L`, the last day of the month, alone or in a list.

These names stand for whole expressions, in capital or small letters: `@hourly` (`0 * * * *`), `@daily` (`0 0 * * *`), `@weekly` (`0 0 * * 0`), `@monthly` (`0 0 1 * *`) and `@yearly` (`0 0 1 1 *`).

It returns an object for the other two functions. What the object holds is up to you.

It throws an `Error` for anything else: a wrong number of fields, a value outside its field, a range whose end is before its start, a step of 0, an empty part, a number with a sign or a decimal point, an unknown name. When one field is at fault, the message contains the name of that field: `minute`, `hour`, `day of month`, `month` or `day of week`.

## matches(expression, date)

Whether the minute that contains `date` belongs to the schedule. `expression` is a string or the object from `parse`.

When neither the day of the month nor the day of the week begins with `*`, a day belongs when either of the two fits. Otherwise both have to fit.

## next(expression, from, count = 1)

An array with the next `count` times of the schedule as `Date` objects, in order, each at second 0 and strictly after `from`. `from` is not changed. `expression` is a string or the object from `parse`.

It throws an `Error` whose message contains `never` when the schedule has no time in the 30 years after `from`, such as `0 0 30 2 *`. It has to find a time on 29 February within a second.
