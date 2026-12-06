# Copyright (c) 2026 Waylit
# SPDX-License-Identifier: MIT
#
# Overlay scraper for django-crispy-forms (Sphinx docs). Copied into a DevDocs
# checkout by pipeline/build.mjs before `thor docs:generate crispy_forms`.

module Docs
  class CrispyForms < UrlScraper
    self.name = 'Django Crispy Forms'
    self.slug = 'crispy_forms'
    self.type = 'sphinx'
    self.release = '2.4'
    self.base_url = 'https://django-crispy-forms.readthedocs.io/en/2.4/'
    self.root_path = 'index.html'
    self.links = {
      home: 'https://django-crispy-forms.readthedocs.io/',
      code: 'https://github.com/django-crispy-forms/django-crispy-forms'
    }

    html_filters.push 'sphinx/clean_html', 'crispy_forms/entries'

    options[:skip] = %w(genindex.html search.html py-modindex.html)

    options[:attribution] = <<-HTML
      &copy; 2011-2026 Miguel Araujo Perez and contributors<br>
      Licensed under the MIT License.
    HTML
  end
end
