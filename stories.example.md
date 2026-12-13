# My stories

Made-up examples that show the format. Copy this file to `data/stories.md` to start from it.

---

## 1. Library booking outage

**S.** I maintained the room-booking site for our university library. During exam week, bookings started to fail.

**T.** I was the only student developer on call, and about 400 students booked rooms every day.

**A.** I had released a change that morning and only tested it with my own account. I rolled it back first, then told the librarians what had happened and how to book by phone. After that I found the cause: my change assumed that every user had a department, and exchange students don't.

**R.** Bookings worked again after 25 minutes. I added a test for accounts with missing fields.

**Since then.** I test with the unusual accounts first, and I never release during exam week.

---

## 2. Dark mode request

**S.** In a student app project, a teammate wanted to add dark mode a week before our demo.

**T.** I led the front end and had to decide whether we could take it on.

**A.** I listed what was left and showed that the search page still failed for long queries. I suggested we fix search first and build dark mode after the demo. My teammate disagreed, so we asked five users. Four of them had hit the search problem.

**R.** We fixed search, the demo went well, and dark mode shipped two weeks later.
