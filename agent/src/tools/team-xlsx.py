#!/usr/bin/python3 -I
"""Emit stored cell values (not formatting or formula evaluation) as CSV."""
import csv
import posixpath
import sys
import xml.etree.ElementTree as xml
from zipfile import ZipFile


def text(node):
    return ''.join(t.text or '' for t in node.findall('.//{*}t'))


def value(cell, shared):
    if cell.get('t') == 'inlineStr':
        return text(cell)
    raw = cell.findtext('{*}v', '')
    return shared[int(raw)] if cell.get('t') == 's' else raw


with ZipFile(sys.argv[1]) as book:
    rels = {rel.get('Id'): rel.get('Target') for rel in xml.fromstring(book.read('xl/_rels/workbook.xml.rels'))}
    sheets = {s.get('name'): rels[s.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')]
              for s in xml.fromstring(book.read('xl/workbook.xml')).findall('.//{*}sheet')}
    name = sys.argv[2] if len(sys.argv) > 2 else next(iter(sheets))
    if name not in sheets:
        sys.exit('Sheets: ' + ', '.join(sheets))
    shared = [text(s) for s in xml.fromstring(book.read('xl/sharedStrings.xml'))] if 'xl/sharedStrings.xml' in book.namelist() else []
    writer = csv.writer(sys.stdout)
    target = posixpath.normpath(posixpath.join('xl', sheets[name])).lstrip('/')
    with book.open(target) as sheet:
        for _, row in xml.iterparse(sheet):
            if not row.tag.endswith('}row'):
                continue
            cells = []
            for cell in row.findall('{*}c'):
                column = 0
                for letter in cell.get('r', ''):
                    if not 'A' <= letter <= 'Z':
                        break
                    column = 26 * column + ord(letter) - 64
                if column > 16384:
                    raise ValueError('Invalid XLSX column')
                cells.extend([''] * (column - len(cells) - 1))
                cells.append(value(cell, shared))
            writer.writerow(cells)
            row.clear()
