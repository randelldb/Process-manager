---
name: read-software-request
description: Reads which software someone asks for, and which details are missing.
---
Take these fields from the email and any later replies:

- `software_name`: the software or online service that the person asks for
- `supplier`: the company that makes it
- `purpose`: what the person will use it for
- `number_of_users`: how many people will use it

Use null for a field that the text does not state. Never guess.
List `software_name`, `purpose` and `number_of_users` under `missing` when they are null. The supplier is optional.
