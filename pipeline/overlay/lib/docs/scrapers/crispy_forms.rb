# Copyright (c) 2026 Waylit
# SPDX-License-Identifier: MIT
#
# Overlay scraper for django-crispy-forms (Sphinx docs). Copied into a DevDocs
# checkout by pipeline/build.mjs before `thor docs:generate crispy_forms`.

module Docs
  class CrispyForms < Sphinx
    self.name = 'Django Crispy Forms'
    self.slug = 'crispy_forms'
    self.type = 'sphinx'
    self.release = '2.4'
    self.base_url = 'https://django-crispy-forms.readthedocs.io/en/latest/'
    self.root_path = 'index.html'
    self.links = {
      home: 'https://django-crispy-forms.readthedocs.io/',
      code: 'https://github.com/django-crispy-forms/django-crispy-forms'
    }

    html_filters.push 'crispy_forms/entries', 'sphinx/clean_html'

    options[:skip] = %w(genindex.html search.html py-modindex.html)

    options[:attribution] = <<-HTML
      &copy; 2011-2026 Miguel Araujo Perez and contributors<br>
      Licensed under the MIT License.
    HTML
  end
end
