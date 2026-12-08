# Customer data in the admin panel

**Date:** 2026-12-08 · **Applies to:** `admin-panel/` and the backend's `/admin` endpoints

## Decision

The admin panel shows no customer's name or phone number. A store the product was shown to objected
that TejoTime could see, and so could leak, its customers' data.

Store owners are unaffected: owner-web and the app still show a store its own customers. In the database,
names and phones are encrypted ([customer-data-encryption.md](customer-data-encryption.md)).

## What was removed

| Where | Before | Now |
|---|---|---|
| Sidebar | Customers: every store's customers, merged by phone, with a CSV export | Gone; `/customers` is a 404 |
| A store's page | A Customers tab | Overview, Visits, Settings |
| A store's Visits tab | A Customer column | Gone |
| Reports | A Customer tab, with a CSV export | Revenue, Customer visit. `?report=customers` opens Revenue |
| Reports → Customer visit | Name and Phone columns, on screen and in the CSV; search by name or phone | No such columns; search by store or service |
| Dashboard | A search box that opened `/customers` | Gone |
| Admin panel API | `GET /api/stores/:id/customers/:customerId/visits` | Gone |
| Backend | `GET /admin/businesses/:id/customers`, `/customers/:customerId/visits` and `/appointments` | Gone (404) |
| Backend | `GET /admin/businesses/:id/visits` rows had `customerId` and `customerName` | Neither |

## What an admin still sees

Counts only: the Customers figures, and the dashboard's "New customers" chart. The chart now reads
`newCustomersByMonth` from `GET /admin/analytics/overview`, which counts in the database. Before, the
panel's server downloaded every customer to count them.

## What is left

An admin can reset a store owner's password and log in to owner-web as them.
