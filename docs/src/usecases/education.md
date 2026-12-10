{{#title Education: learning trees on Atomic}}
# Education: learning trees

Maths and physics stack.
Someone who never quite got fractions gets stuck years later on equations, and the test only says "chapter 7: fail".
A course is a straight line, but knowledge is a tree: every skill builds on others.
If you can see that tree, you can see what you already know, what the next step is, and what is missing when you get stuck.

Two things matter to me here.
The tree should be _open_, so a teacher, a school or anyone else can extend it or link their own tree to it.
And the progress should belong to the _learner_, not to the school or to the vendor of the software, so it goes with them when they leave.
That is exactly the split Atomic is good at: shared terms, data in different drives, and an identity the learner holds.

## What exists today

**Leerboom** is an experimental drive app, version 0.1.0.
Its module is published in the [atomic-plugins](https://github.com/ontola/atomic-plugins) repository, but its catalog entry is not switched on yet, so atomic.place does not offer it in *Apps*.

- It shows a table of Skills as a layered graph of what builds on what.
- Each skill lists its Lessons, and a skill is mastered, available or not yet due. "Not yet due" is advice, never a wall: every skill can be opened.
- "I master this" writes a Mastery row to a table in your own drive. "Path to this goal" shows the skills on the way and suggests the next step.
- A starter tree adds about 30 skills of mathematics and physics, in Dutch.
- Trees in different tables or drives can be linked by marking skills as equivalent.

What it does not do yet: mastery is self-reported, there are no assessments or grades, and the starter lessons do not point at material yet.

Atomic Education is the larger app we are building around it, for secondary school up to the first year of university.
It adds a learning tree of a few hundred skills in maths, physics and music theory, and teaching terms such as cohorts, assignments, submissions and grades, as an ordinary Atomic ontology.
It is early and not public yet.

## How you would build it

- **Shared terms.** Skill, Lesson and Mastery are Classes in an ontology, so every app and every drive means the same thing by them. Ship the ontology with your app instead of creating schema at runtime. See [Shipping an ontology with an app](../schema/classes.md#shipping-an-ontology-with-an-app).
- **Data where it belongs.** The curriculum lives in the school's drive. A learner's progress lives in a drive the learner owns, and the school can be given read access to it. Rights are set per resource and inherited down the [drive hierarchy](../hierarchy.md).
- **A view on rows you already have.** A drive app can add a view to a table, next to Kanban and Calendar, so the same Skill table is a list for the teacher and a tree for the learner. See [Apps](../app/apps.md) and [Build apps for atomic.place](../plugins.md).
- **Or an app of your own.** The same data is reachable from [`@tomic/lib`](../js.md) or [Flutter](../flutter.md), offline included.
- **Material from anywhere.** A Lesson is a resource that links to material, so it can be a document in atomic.place, a video elsewhere, or a lesson written with the [AI chat](../app/ai-chat.md).

What the engine does not decide for you: who may grade, and what counts as a passed assessment.
Those are rules of your app. See [what the engine does not decide](../atomic-sync/building-on-the-sync-engine.md#what-the-engine-does-not-decide).
