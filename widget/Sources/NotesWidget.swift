// The ForgeNotes widget for the macOS desktop and Notification Centre.
//
// It shows the few latest notes and a way to start a new one. It reads one small file the
// ForgeNotes app keeps for it (ids, one-line titles and times only: no note text, no
// sign-in) and it opens two links, which the app answers:
//   forgenotes-recorder://note/new     the quick note panel
//   forgenotes-recorder://note/<id>    that note, on the web
// A widget cannot take typing, on any Apple platform: New note opens the panel to type in.
// The widget has no network access and does not know who is signed in beyond yes or no.

import SwiftUI
import WidgetKit

// The group the app and this extension share. The team prefix is what lets a Developer ID
// app use an app group on macOS with no provisioning profile.
let forgeNotesGroup = "X36AQ2X3XN.io.thecontentforge.forgenotes"
let forgeNotesSnapshotFile = "notes-widget.json"

struct WidgetNote: Decodable, Identifiable {
    let id: String
    let title: String
    let at: String?
}

struct WidgetSnapshot: Decodable {
    let signedIn: Bool
    let key: String?
    let waiting: Int?
    let notes: [WidgetNote]

    static let empty = WidgetSnapshot(signedIn: false, key: nil, waiting: nil, notes: [])

    static func read() -> WidgetSnapshot {
        guard let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: forgeNotesGroup) else { return .empty }
        let file = folder.appendingPathComponent(forgeNotesSnapshotFile)
        guard let data = try? Data(contentsOf: file),
              let snapshot = try? JSONDecoder().decode(WidgetSnapshot.self, from: data) else { return .empty }
        return snapshot
    }
}

struct NotesEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshot
}

struct NotesProvider: TimelineProvider {
    func placeholder(in context: Context) -> NotesEntry {
        NotesEntry(date: Date(), snapshot: .empty)
    }

    func getSnapshot(in context: Context, completion: @escaping (NotesEntry) -> Void) {
        completion(NotesEntry(date: Date(), snapshot: WidgetSnapshot.read()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<NotesEntry>) -> Void) {
        // The app cannot tell the system that the file changed, so the widget looks again
        // every fifteen minutes (the system may make that longer).
        let entry = NotesEntry(date: Date(), snapshot: WidgetSnapshot.read())
        completion(Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(15 * 60))))
    }
}

private let newNoteLink = URL(string: "forgenotes-recorder://note/new")!

private func noteLink(_ id: String) -> URL {
    URL(string: "forgenotes-recorder://note/\(id)") ?? newNoteLink
}

// "Today", or the day and month.
private func dayLabel(_ iso: String?) -> String {
    guard let iso else { return "" }
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return "" }
    if Calendar.current.isDateInToday(date) { return "Today" }
    let formatter = DateFormatter()
    formatter.setLocalizedDateFormatFromTemplate("MMMd")
    return formatter.string(from: date)
}

struct NewNoteLabel: View {
    let key: String?

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "square.and.pencil")
                .font(.system(size: 15, weight: .semibold))
            Text("New note")
                .font(.system(size: 14, weight: .semibold))
            if let key, !key.isEmpty {
                Spacer(minLength: 4)
                Text(key)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }
        }
    }
}

struct SmallNotesView: View {
    let snapshot: WidgetSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Image(systemName: "square.and.pencil")
                .font(.system(size: 26, weight: .semibold))
            Spacer(minLength: 0)
            Text("New note")
                .font(.system(size: 16, weight: .semibold))
            if let key = snapshot.key, !key.isEmpty {
                Text(key)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(newNoteLink)
    }
}

struct MediumNotesView: View {
    let snapshot: WidgetSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Link(destination: newNoteLink) {
                NewNoteLabel(key: snapshot.key)
            }
            Divider()
            if !snapshot.signedIn {
                Text("Sign in to ForgeNotes to see your notes here.")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            } else if snapshot.notes.isEmpty {
                Text("No notes yet.")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            } else {
                ForEach(snapshot.notes.prefix(3)) { note in
                    Link(destination: noteLink(note.id)) {
                        HStack(spacing: 8) {
                            Text(note.title)
                                .font(.system(size: 13))
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            Text(dayLabel(note.at))
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct NotesWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: NotesEntry

    var body: some View {
        Group {
            if family == .systemSmall {
                SmallNotesView(snapshot: entry.snapshot)
            } else {
                MediumNotesView(snapshot: entry.snapshot)
            }
        }
        .containerBackground(.fill.tertiary, for: .widget)
    }
}

struct NotesWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "io.thecontentforge.forgenotes.notes", provider: NotesProvider()) { entry in
            NotesWidgetView(entry: entry)
        }
        .configurationDisplayName("ForgeNotes")
        .description("Start a note, and see your latest ones.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

@main
struct ForgeNotesWidgetBundle: WidgetBundle {
    var body: some Widget {
        NotesWidget()
    }
}
