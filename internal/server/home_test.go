package server

import (
	"net/url"
	"testing"
	"time"
)

func TestParseHomeQueryFlexibleRanges(t *testing.T) {
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.Local)

	q, err := parseHomeQuery(url.Values{"days": {"14"}}, now)
	if err != nil || q.WindowDays != 14 || q.AllTime {
		t.Fatalf("days=14: q=%+v err=%v", q, err)
	}

	q, err = parseHomeQuery(url.Values{"days": {"all"}}, now)
	if err != nil || !q.AllTime || q.WindowDays != 0 {
		t.Fatalf("days=all: q=%+v err=%v", q, err)
	}

	q, err = parseHomeQuery(url.Values{"from": {"2026-11-01"}, "to": {"2026-11-30"}}, now)
	if err != nil || q.From != "2026-11-01" || q.To != "2026-11-30" || q.AllTime {
		t.Fatalf("custom range: q=%+v err=%v", q, err)
	}

	if _, err := parseHomeQuery(url.Values{"days": {"400"}}, now); err == nil {
		t.Fatalf("expected error for days=400")
	}
	if _, err := parseHomeQuery(url.Values{"from": {"2026-12-10"}, "to": {"2026-12-01"}}, now); err == nil {
		t.Fatalf("expected error for from > to")
	}
	if _, err := parseHomeQuery(url.Values{"from": {"2020-01-01"}, "to": {"2026-12-01"}}, now); err == nil {
		t.Fatalf("expected error for >730 day custom span")
	}
}
