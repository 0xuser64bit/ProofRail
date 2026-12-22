# Night Shift sample target

A tiny standalone repository used to exercise the full live repair path against a real SonarQube
Cloud issue. It intentionally contains one CRITICAL bug (`typescript:S2871`): `Array.prototype.sort`
without an explicit compare function.

The SonarQube project is
[`proofrail-sample-target`](https://sonarcloud.io/project/overview?id=proofrail-sample-target).
Copy this directory to a separate path and initialize its own Git repository to reproduce a live
shift without nesting a repository inside ProofRail:

```sh
cp -R examples/nightshift-sample-target /tmp/proofrail-sample-target
cd /tmp/proofrail-sample-target
git init -b main
git config user.name "Proofrail Demo"
git config user.email "proofrail-demo@example.invalid"
git add -A && git commit -m "chore: create sample repair target"
```

Run `node --test` to confirm the existing test passes, then point a live Night Shift at the copy.
Genuine completed evidence from a real run against this target is in
`runs/shift_20261222154806773_15a426/`.
