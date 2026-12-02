"""Tests de l'hôte natif contre un vrai notmuch, sur un Maildir temporaire
organisé comme celui de Thunderbird (fichiers .msf à ignorer).

    python3 -m unittest discover -s tests
"""

import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
HOST = os.path.join(HERE, "..", "host", "notmuch_host.py")

MESSAGES = {
    "INBOX/cur/a1": ("alice@example.org", "Rapport trimestriel", "a1@test",
                     "Mon, 01 Jan 2024 10:00:00 +0000", None, "Chiffres du rapport"),
    "INBOX/cur/a2": ("bob@example.org", "Re: Rapport trimestriel", "a2@test",
                     "Tue, 02 Jan 2024 10:00:00 +0000", "a1@test", "Merci pour le rapport"),
    "Archives/cur/a3": ("carol@example.org", "Repas", "a3@test",
                        "Wed, 03 Jan 2024 10:00:00 +0000", None, "On déjeune ?"),
}


def write_mail(root, rel, sender, subject, mid, date, reply_to, body):
    path = os.path.join(root, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    headers = [f"From: {sender}", "To: moi@example.org", f"Subject: {subject}",
               f"Message-ID: <{mid}>", f"Date: {date}"]
    if reply_to:
        headers += [f"In-Reply-To: <{reply_to}>", f"References: <{reply_to}>"]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(headers) + "\n\n" + body + "\n")


@unittest.skipUnless(shutil.which("notmuch"), "notmuch n'est pas installé")
class HostTest(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.mail = os.path.join(self.tmp, "mail")
        for rel, args in MESSAGES.items():
            write_mail(self.mail, rel, *args)
        # Fichiers propres à Thunderbird, à ignorer
        with open(os.path.join(self.mail, "INBOX.msf"), "w") as fh:
            fh.write("// <!-- <mdb:mork:z v=\"1.4\"/> -->\n")
        self.nm_config = os.path.join(self.tmp, "notmuch-config")
        with open(self.nm_config, "w") as fh:
            fh.write(f"[database]\npath={self.mail}\n"
                     "[new]\ntags=unread;inbox;\nignore=/.*[.]msf$/\n"
                     "[maildir]\nsynchronize_flags=false\n")
        self.host_config = os.path.join(self.tmp, "host.json")
        with open(self.host_config, "w") as fh:
            json.dump({"env": {"NOTMUCH_CONFIG": self.nm_config}}, fh)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def call(self, *requests):
        """Envoie une ou plusieurs requêtes à un seul processus hôte."""
        env = dict(os.environ, THUNDERBIRD_NOTMUCH_HOST_CONFIG=self.host_config)
        env.pop("NOTMUCH_CONFIG", None)
        data = b""
        for req in requests:
            raw = json.dumps(req).encode()
            data += struct.pack("=I", len(raw)) + raw
        proc = subprocess.run([sys.executable, HOST], input=data,
                              capture_output=True, env=env, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        out, replies = proc.stdout, []
        while out:
            (n,) = struct.unpack("=I", out[:4])
            replies.append(json.loads(out[4:4 + n]))
            out = out[4 + n:]
        self.assertEqual(len(replies), len(requests))
        return replies if len(replies) > 1 else replies[0]

    def index(self):
        r = self.call({"cmd": "new"})
        self.assertTrue(r["ok"], r)
        return r

    def test_ping(self):
        r = self.call({"cmd": "ping"})
        self.assertTrue(r["ok"], r)
        self.assertIn("notmuch", r["result"]["version"])
        self.assertEqual(r["result"]["database"], self.mail)

    def test_new_ignores_thunderbird_files(self):
        r = self.index()
        self.assertIn("3 new messages", r["result"]["output"])
        self.assertNotIn("Note: Ignoring non-mail file", r["result"]["warnings"])

    def ids(self, r):
        self.assertTrue(r["ok"], r)
        return [m["id"] for m in r["result"]["messages"]]

    def test_search_order_paging_and_count(self):
        self.index()
        r = self.call({"cmd": "search", "query": "rapport"})
        self.assertEqual(self.ids(r), ["a2@test", "a1@test"])
        self.assertEqual(r["result"]["total"], 2)

        r = self.call({"cmd": "search", "query": "rapport", "sort": "oldest-first",
                       "limit": 1, "offset": 1})
        self.assertEqual(self.ids(r), ["a2@test"])

    def test_search_returns_headers_folders_and_commands(self):
        # Un même message rangé dans deux dossiers, dont un sous-dossier
        write_mail(self.mail, "INBOX.sbd/Projets/cur/dup",
                   *MESSAGES["Archives/cur/a3"])
        self.index()
        r = self.call({"cmd": "search", "query": "from:carol"})
        self.assertTrue(r["ok"], r)
        (m,) = r["result"]["messages"]
        self.assertEqual(m["id"], "a3@test")
        self.assertEqual(m["subject"], "Repas")
        self.assertEqual(m["from"], "carol@example.org")
        self.assertEqual(m["date"], 1704276000 * 1000)
        self.assertIn("inbox", m["tags"])
        self.assertEqual(sorted(m["folders"]), ["Archives", "INBOX.sbd/Projets"])
        self.assertEqual(r["result"]["commands"], [
            f"NOTMUCH_CONFIG={self.nm_config} notmuch search --format=json "
            "--output=messages --sort=newest-first --limit=100 --offset=0 -- from:carol",
            f"NOTMUCH_CONFIG={self.nm_config} notmuch count -- from:carol",
        ])

    def test_commands_are_shell_quoted(self):
        self.index()
        r = self.call({"cmd": "search", "query": "subject:\"rapport trimestriel\"",
                       "count": False})
        self.assertEqual(self.ids(r), ["a2@test", "a1@test"])
        (cmd,) = r["result"]["commands"]
        self.assertTrue(cmd.endswith("-- 'subject:\"rapport trimestriel\"'"), cmd)

    def test_thread_and_folder_queries(self):
        self.index()
        r = self.call({"cmd": "search", "query": 'thread:{id:"a2@test"}'})
        self.assertEqual(sorted(self.ids(r)), ["a1@test", "a2@test"])
        r = self.call({"cmd": "search", "query": "folder:Archives"})
        self.assertEqual(self.ids(r), ["a3@test"])
        r = self.call({"cmd": "search", "query": 'from:"carol@example.org"'})
        self.assertEqual(self.ids(r), ["a3@test"])

    def test_threads_view(self):
        self.index()
        r = self.call({"cmd": "threads", "query": "rapport or repas"})
        self.assertTrue(r["ok"], r)
        res = r["result"]
        self.assertEqual(res["total"], 2)
        self.assertEqual([t["subject"] for t in res["threads"]],
                         ["Repas", "Rapport trimestriel"])
        rapport = res["threads"][1]
        self.assertEqual((rapport["matched"], rapport["total"]), (2, 2))
        self.assertIn("alice@example.org", rapport["authors"])
        self.assertIn("--output=summary", res["commands"][0])
        self.assertIn("count --output=threads", res["commands"][1])
        # Les messages d'un fil
        r = self.call({"cmd": "search", "query": f"thread:{rapport['thread']}",
                       "sort": "oldest-first", "count": False})
        self.assertEqual(self.ids(r), ["a1@test", "a2@test"])

    def test_tag_messages_and_threads(self):
        self.index()
        r = self.call({"cmd": "tag", "ids": ["a1@test"], "add": ["à suivre", "wp1"],
                       "remove": ["inbox"]})
        self.assertTrue(r["ok"], r)
        self.assertEqual(sorted(r["result"]["messages"]["a1@test"]),
                         ["unread", "wp1", "à suivre"])
        self.assertIn("'+à suivre' +wp1 -inbox -- 'id:\"a1@test\"'", r["result"]["commands"][0])

        r = self.call({"cmd": "threads", "query": "id:a2@test"})
        tid = r["result"]["threads"][0]["thread"]
        r = self.call({"cmd": "tag", "threads": [tid], "add": ["fil"]})
        self.assertTrue(r["ok"], r)
        self.assertIn("fil", r["result"]["threads"][tid])
        r = self.call({"cmd": "search", "query": "tag:fil", "count": False})
        self.assertEqual(sorted(self.ids(r)), ["a1@test", "a2@test"])

        r = self.call({"cmd": "tags"})
        self.assertEqual(r["result"]["tags"], ["fil", "inbox", "unread", "wp1", "à suivre"])

    def test_tag_validation(self):
        self.index()
        bad = [
            {"cmd": "tag", "ids": ["a1@test"], "add": ["-x"]},
            {"cmd": "tag", "ids": ["a1@test"], "add": ["  "]},
            {"cmd": "tag", "ids": ["a1@test"]},
            {"cmd": "tag", "add": ["x"]},
            {"cmd": "tag", "threads": ["0001 or *"], "add": ["x"]},
        ]
        for reply in self.call(*bad):
            self.assertFalse(reply["ok"], reply)
        r = self.call({"cmd": "search", "query": "tag:x", "count": False})
        self.assertEqual(self.ids(r), [])

    def test_query_is_never_an_option(self):
        self.index()
        r = self.call({"cmd": "search", "query": "--output=files"})
        self.assertEqual(self.ids(r), [])

    def test_errors(self):
        self.index()
        replies = self.call({"cmd": "search", "query": "   "},
                            {"cmd": "bogus"},
                            {"cmd": "search", "query": "rapport", "limit": "abc"})
        self.assertFalse(replies[0]["ok"])
        self.assertFalse(replies[1]["ok"])
        self.assertTrue(replies[2]["ok"])        # limite invalide -> défaut

    def test_missing_notmuch_binary(self):
        with open(self.host_config, "w") as fh:
            json.dump({"notmuch": "/nonexistent/notmuch"}, fh)
        r = self.call({"cmd": "ping"})
        self.assertFalse(r["ok"])
        self.assertIn("introuvable", r["error"])


if __name__ == "__main__":
    unittest.main()
