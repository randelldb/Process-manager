"""Finds the supplier of a piece of software. The list is made up."""
import json
import sys

SUPPLIERS = {"drawboard": "Example Drawing Ltd", "notekeeper": "Sample Notes Inc"}

request = json.load(sys.stdin)
json.dump({"supplier": SUPPLIERS.get(request["software"].lower())}, sys.stdout)
